import {
  placeInDirs,
  addPresent,
  addToFolder,
  canRelocate,
  movedTo,
  decide,
  folderFor,
  folderState,
  humanBytes,
  joinPath,
  inPeriod,
  keepKind,
  monthsOf,
  plan,
  retryOnce,
  sanitizeSegment,
  variantKey as variantKeyOf,
  targetFolders,
  type FolderState,
  type Kinds,
  type Lang,
  type MonthCount,
  type PlanEntry,
  type Pairing,
  type Period,
  type Sorting,
} from './logic';
import { parseHashList, SOLO_LIST, type PcHash } from './diskReport';
import { fromBase64, utf8 } from './exif';
import { galleryMedia } from './gallery';
import { lang as phoneLang, t } from './i18n';
import { errorCode, errorMessage, Pg, type LoginInfo, type MediaItem } from './native';
import { emptySettings, loadIndex, patchIndex, rememberIdentity, type CopyIndex, type PcSettings } from './store';

export type Phase = 'connect' | 'scan' | 'compare' | 'prepare' | 'send' | 'verify' | 'done';

/** Les étapes d'une sauvegarde, dans l'ordre, pour l'écran d'attente avant le premier envoi. */
export const BACKUP_STEPS: Phase[] = ['connect', 'scan', 'compare', 'prepare', 'send'];

/** Ce que fait l'étape en cours, et où elle en est quand on le sait (`total` à 0 : on ne sait pas). */
type Detail = (detail: string, done?: number, total?: number) => void;

export type Live = { id: string; name: string; uri: string; size: number; bytes: number; video?: boolean };

export type Progress = {
  phase: Phase;
  totalFiles: number;
  doneFiles: number;
  totalBytes: number;
  doneBytes: number;
  /** Octets par seconde, sur ce qui est vraiment passé sur le réseau (moyenne glissante). */
  speed: number;
  /** Secondes restantes. */
  eta: number;
  live: Live[];
  uploaded: number;
  skipped: number;
  failed: number;
  detail?: string;
  /** Avancement de l'étape en cours avant l'envoi (dossiers lus, tailles vérifiées…). */
  stepDone?: number;
  stepTotal?: number;
};

export type BackupResult = {
  uploaded: number;
  skipped: number;
  failed: number;
  cancelled: boolean;
  bytes: number;
  seconds: number;
  errors: string[];
  encrypted: boolean;
};

/** Fichiers envoyés en même temps : les petites photos s'enchaînent sans temps mort. */
const PARALLEL = 3;

const emptyProgress = (phase: Phase): Progress => ({
  phase, totalFiles: 0, doneFiles: 0, totalBytes: 0, doneBytes: 0, speed: 0, eta: 0,
  live: [], uploaded: 0, skipped: 0, failed: 0,
});

let stopRequested = false;

export function stop(): void {
  stopRequested = true;
  Pg.cancel();
}

const cancelledError = () => Object.assign(new Error(t.stopped), { code: 'CANCELLED' });

// Une sauvegarde ou une vérification en cours. « Arrêter » est un seul drapeau pour tout : la
// comparaison de l'accueil attend donc qu'elles soient finies au lieu de remettre ce drapeau à
// zéro sous leurs pieds (un Arrêter tout juste demandé aurait été effacé).
let longOp: Promise<unknown> | null = null;

async function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  while (longOp) await longOp.catch(() => {});
  const run = fn();
  longOp = run;
  try {
    return await run;
  } finally {
    if (longOp === run) longOp = null;
  }
}

/** Remet « Arrêter » à zéro avant une opération, sauf pendant une sauvegarde ou une vérification. */
export function resetStop(): void {
  if (longOp) return;
  stopRequested = false;
  Pg.resetCancel();
}

/**
 * Tailles lues fichier par fichier, par lots : sur une grosse galerie ça fait des milliers
 * d'allers-retours, donc l'avancement s'affiche et Arrêter est pris en compte entre deux lots.
 */
async function statInBatches(paths: string[], onDetail: Detail): Promise<number[]> {
  const out: number[] = [];
  if (paths.length > 200) onDetail(t.checkingOne(0, paths.length), 0, paths.length);
  for (let i = 0; i < paths.length; i += 200) {
    if (stopRequested) throw cancelledError();
    out.push(...(await again(() => Pg.statFiles(paths.slice(i, i + 200)))));
    const done = Math.min(i + 200, paths.length);
    if (paths.length > 200) onDetail(t.checkingOne(done, paths.length), done, paths.length);
  }
  return out;
}

/** Une coupure en route : un nouvel essai, sur une connexion neuve (sauf si on a demandé l'arrêt). */
const again = <T>(op: () => Promise<T>) => retryOnce(op, (e) => errorCode(e) === 'CONNECTION' && !stopRequested);

let identityListener: ((pcId: string, identity: string) => void) | null = null;

/** Prévenu quand un PC enregistré avant le contrôle du nom vient d'être identifié. */
export function onPcIdentified(fn: ((pcId: string, identity: string) => void) | null): void {
  identityListener = fn;
}

export async function connect(pc: PcSettings, password: string) {
  const info = await Pg.connect({
    host: pc.host, share: pc.share, user: pc.user, password, encrypt: pc.encrypt, identity: pc.identity ?? '',
  });
  if (pc.id && !pc.identity && info.identity) {
    await rememberIdentity(pc.id, info.identity);
    identityListener?.(pc.id, info.identity);
  }
  return info;
}

/** Ajoute (ou corrige) un fichier dans l'état d'un dossier. */
function upsertRemote(st: FolderState, f: { name: string; size: number }) {
  const existing = st.byKey.get(variantKeyOf(f.name))?.find((x) => x.name.toLowerCase() === f.name.toLowerCase());
  if (existing) existing.size = f.size;
  else addToFolder(st, f);
}

const dirOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const baseOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** Identité d'un original : un « .part » n'est repris que s'il vient du même fichier. */
const sourceKey = (m: MediaItem) => `${m.uri}|${m.size}|${m.modified}`;

/** Fait tourner `fn` sur chaque élément, `n` à la fois. */
async function pool<T>(items: T[], n: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (!stopRequested) {
      const i = next++;
      if (i >= items.length) return;
      await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
}

/** Vitesse sur les 5 dernières secondes, plus parlante qu'une moyenne depuis le début. */
function speedMeter() {
  const samples: [number, number][] = [];
  return (total: number) => {
    const now = Date.now();
    samples.push([now, total]);
    while (samples.length > 2 && now - samples[0][0] > 5000) samples.shift();
    const [t0, b0] = samples[0];
    return now > t0 ? ((total - b0) * 1000) / (now - t0) : 0;
  };
}

export type Stats = {
  total: number;
  totalBytes: number;
  saved: number;
  savedBytes: number;
  pending: MediaItem[];
  pendingBytes: number;
  /** Les plus récents : une photo et une vidéo, pour montrer le rangement. */
  samples: MediaItem[];
  /** Les mois présents dans les albums choisis (avant le filtre de période). */
  months: MonthCount[];
};

async function sourceItems(albumIds: string[], kinds: Kinds): Promise<MediaItem[]> {
  return (await galleryMedia(albumIds)).filter((m) => keepKind(m, kinds));
}

/** Ce qui est déjà sur le PC d'après les sauvegardes passées, sans toucher au réseau. */
export async function stats(albumIds: string[], kinds: Kinds, period: Period, pcId: string): Promise<Stats> {
  const [all, index] = await Promise.all([sourceItems(albumIds, kinds), loadIndex(pcId)]);
  const months = monthsOf(all);
  const items = all.filter((m) => inPeriod(m, period));
  const photo = items.find((m) => !m.video);
  const video = items.find((m) => m.video);
  const samples = [photo, video].filter((m): m is MediaItem => !!m);
  const s: Stats = { total: items.length, totalBytes: 0, saved: 0, savedBytes: 0, pending: [], pendingBytes: 0, samples, months };
  for (const m of items) {
    s.totalBytes += m.size;
    const known = index[m.id];
    if (known && known.size === m.size) {
      s.saved++;
      s.savedBytes += m.size;
    } else {
      s.pending.push(m);
      s.pendingBytes += m.size;
    }
  }
  return s;
}

export type Comparison = {
  index: CopyIndex;
  /** Ce que la comparaison a trouvé sur le PC et que l'index ne savait pas encore. */
  found: CopyIndex;
  entries: PlanEntry<MediaItem>[];
  /** À envoyer, avec le nom qu'ils auront sur le PC. */
  uploads: PlanEntry<MediaItem>[];
  /** Déjà sur le PC (même nom, même taille). */
  already: number;
  alreadyBytes: number;
  /** À envoyer sous « nom (1) » : un autre fichier porte déjà ce nom sur le PC. */
  renamed: number;
  /** Fichiers des dossiers visés qui ne viennent pas de ce téléphone (autre appareil, copie à la main). */
  extraOnPc: number;
  /** Fichiers que la liste du PC montrait mal (absents ou taille périmée), vérifiés un par un. */
  checkedOneByOne: number;
  folders: string[];
  /**
   * Le même fichier (nom, taille) dans deux albums : le second sera sur le PC grâce à l'envoi du
   * premier, pas avant. Par chemin prévu (en minuscules), noté dans l'index une fois envoyé.
   */
  twins: Map<string, MediaItem[]>;
};

type Selection = {
  pc: PcSettings;
  albumIds: string[];
  kinds: Kinds;
  period: Period;
  sorting: Sorting;
  lang: Lang;
  /** Médias retirés à la main de cet envoi. */
  exclude?: Set<string>;
};

/**
 * Ce que le PC a déjà et ce qui manque, sans rien envoyer. Lit chaque dossier visé (4 à la fois),
 * plus ceux où l'index dit avoir déjà copié un fichier : si le rangement a changé, on ne recopie
 * pas ce qui est déjà sur le PC.
 */
async function compareWithPc(opts: Selection, onDetail: Detail, onScanned?: (count: number) => void): Promise<Comparison> {
  const { pc } = opts;
  // Les noms de dossiers suivent la langue fixée pour ce PC, pas celle du téléphone.
  const lang = pc.lang ?? opts.lang;
  const found: CopyIndex = {};
  const items = (await sourceItems(opts.albumIds, opts.kinds)).filter(
    (m) => inPeriod(m, opts.period) && !opts.exclude?.has(m.id),
  );
  const index: CopyIndex = await loadIndex(pc.id);
  onScanned?.(items.length);

  const targets = targetFolders(items, opts.sorting, lang);
  const dirs = new Set(targets.map((f) => joinPath(pc.folder, f)));
  for (const m of items) {
    const k = index[m.id];
    if (k && k.size === m.size) dirs.add(dirOf(k.path));
  }
  const states = new Map<string, FolderState>();
  const all = [...dirs];
  let listed = 0;
  onDetail(t.cmpFolders(0, all.length), 0, all.length);
  // Les sous-dossiers des mois (« 2026 Novembre/La Réunion ») : ce qu'on y a rangé à la main
  // compte comme déjà sur le PC. Trois niveaux au plus, sans « _Doublons » ni dossiers cachés.
  const targetDirs = new Set(targets.map((f) => joinPath(pc.folder, f)));
  const subQueue: { root: string; sub: string; depth: number }[] = [];
  const subFiles: { root: string; f: { name: string; size: number; sub: string } }[] = [];
  const keepDir = (name: string) => !name.startsWith('.') && !/^_doublons$/i.test(name);
  await pool(all, 4, async (d) => {
    const entries = await again(() => Pg.list(d));
    states.set(d, folderState(entries.filter((e) => !e.dir)));
    if (targetDirs.has(d)) {
      for (const e of entries) if (e.dir && keepDir(e.name)) subQueue.push({ root: d, sub: e.name, depth: 1 });
    }
    listed++;
    onDetail(t.cmpFolders(listed, all.length), listed, all.length);
  });
  let subs = 0;
  while (subQueue.length && !stopRequested) {
    const batch = subQueue.splice(0, subQueue.length);
    await pool(batch, 4, async ({ root, sub, depth }) => {
      const entries = await again(() => Pg.list(joinPath(root, sub)));
      onDetail(t.cmpSubfolders(++subs));
      for (const e of entries) {
        if (e.dir) {
          if (depth < 3 && keepDir(e.name)) subQueue.push({ root, sub: joinPath(sub, e.name), depth: depth + 1 });
        } else if (!e.name.toLowerCase().endsWith('.part')) {
          subFiles.push({ root, f: { name: e.name, size: e.size, sub } });
        }
      }
    });
  }
  // Interrompue (Arrêter) : des dossiers n'ont pas été lus, le résultat serait faux.
  if (stopRequested) throw cancelledError();
  for (const { root, f } of subFiles) {
    const st = states.get(root);
    if (st) addPresent(st, f);
  }
  // « Disque dur seulement » : ce que le PC a copié, vérifié puis retiré compte comme sauvegardé.
  const solo = await readSoloList().catch(() => null);
  solo?.forEach((h, path) => {
    const at = placeInDirs(path, dirs, targetDirs);
    const st = at && states.get(at.root);
    if (st) addPresent(st, { name: at.name, size: h.size, sub: at.sub });
  });
  const before = new Map<string, number>();
  for (const f of targets) before.set(joinPath(pc.folder, f), states.get(joinPath(pc.folder, f))?.names.size ?? 0);

  const matched = new Map<string, Set<string>>();
  const match = (path: string) => {
    const d = dirOf(path);
    if (!before.has(d)) return;
    const set = matched.get(d) ?? new Set<string>();
    set.add(baseOf(path).toLowerCase());
    matched.set(d, set);
  };

  let already = 0;
  let alreadyBytes = 0;
  let checkedOneByOne = 0;
  const fresh: MediaItem[] = [];
  const doubtful: { m: MediaItem; path: string }[] = [];
  for (const m of items) {
    const k = index[m.id];
    if (k && k.size === m.size) {
      const name = baseOf(k.path).toLowerCase();
      const st = states.get(dirOf(k.path));
      if (st?.byKey.get(variantKeyOf(name))?.some((f) => f.name.toLowerCase() === name && f.size === m.size)) {
        already++;
        alreadyBytes += m.size;
        match(k.path);
        continue;
      }
      // Envoyé d'après l'index, mais absent de la liste : on demande au fichier lui-même.
      doubtful.push({ m, path: k.path });
      continue;
    }
    fresh.push(m);
  }
  if (doubtful.length) {
    const sizes = await statInBatches(doubtful.map((d) => d.path), onDetail);
    doubtful.forEach(({ m, path }, i) => {
      if (sizes[i] === m.size) {
        already++;
        alreadyBytes += m.size;
        checkedOneByOne++;
        match(path);
        const st = states.get(dirOf(path));
        if (st) upsertRemote(st, { name: baseOf(path), size: m.size });
      } else {
        fresh.push(m);
      }
    });
  }
  // Même nom mais autre taille dans la liste : Windows a pu y laisser une taille périmée.
  // On relit la vraie taille avant de conclure à un autre fichier (et de l'envoyer en « nom (1) »).
  const recheck: { f: { name: string; size: number }; path: string }[] = [];
  for (const m of fresh) {
    const f = folderFor(m, opts.sorting, lang);
    const same = states.get(joinPath(pc.folder, f))?.byKey.get(variantKeyOf(sanitizeSegment(m.name)));
    if (same && !same.some((x) => x.size === m.size)) {
      for (const x of same) recheck.push({ f: x, path: joinPath(pc.folder, f, x.sub ?? '', x.name) });
    }
  }
  if (recheck.length) {
    const sizes = await statInBatches(recheck.map((r) => r.path), onDetail);
    recheck.forEach((r, i) => {
      if (sizes[i] >= 0 && sizes[i] !== r.f.size) {
        r.f.size = sizes[i];
        checkedOneByOne++;
      }
    });
  }

  const folders = new Map<string, FolderState>();
  for (const f of targets) folders.set(f, states.get(joinPath(pc.folder, f)) ?? folderState([]));
  // Ce qui est vraiment sur le PC, avant que le plan n'y ajoute les envois prévus.
  const onPc = new Set<string>();
  folders.forEach((st, f) =>
    st.byKey.forEach((list) => {
      for (const x of list) onPc.add(`${f}|${(x.sub ? joinPath(x.sub, x.name) : x.name).toLowerCase()}|${x.size}`);
    }),
  );
  const entries = plan(fresh, folders, opts.sorting, lang);
  const twins = new Map<string, MediaItem[]>();
  const uploads: PlanEntry<MediaItem>[] = [];
  let renamed = 0;
  for (const e of entries) {
    const path = joinPath(pc.folder, e.folder, e.remoteName);
    if (e.action === 'skip' && !onPc.has(`${e.folder}|${e.remoteName.toLowerCase()}|${e.item.size}`)) {
      // Pas encore sur le PC : l'envoi de son jumeau l'y mettra. Rien dans l'index d'ici là.
      const list = twins.get(path.toLowerCase()) ?? [];
      list.push(e.item);
      twins.set(path.toLowerCase(), list);
    } else if (e.action === 'skip') {
      index[e.item.id] = { path, size: e.item.size };
      found[e.item.id] = { path, size: e.item.size };
      already++;
      alreadyBytes += e.item.size;
      match(path);
    } else {
      uploads.push(e);
      if (e.remoteName.toLowerCase() !== sanitizeSegment(e.item.name).toLowerCase()) renamed++;
    }
  }
  let extraOnPc = 0;
  before.forEach((count, d) => {
    extraOnPc += Math.max(0, count - (matched.get(d)?.size ?? 0));
  });
  return { index, found, entries, uploads, already, alreadyBytes, renamed, extraOnPc, checkedOneByOne, folders: targets, twins };
}

/** Un fichier texte de la racine du partage (déjà connecté), par morceaux de 1 Mo (64 Mo au plus), ou null. */
export async function readShareText(name: string): Promise<string | null> {
  const parts: Uint8Array[] = [];
  for (let offset = 0; offset < 64 * 2 ** 20; offset += 2 ** 20) {
    let b64: string | null;
    try {
      b64 = await again(() => Pg.readRemote(name, offset, 2 ** 20));
    } catch (e) {
      // Fichier absent : null sur Android, erreur NOT_FOUND sur iPhone.
      if (errorCode(e) !== 'NOT_FOUND') throw e;
      b64 = null;
    }
    if (b64 == null) {
      if (!offset) return null;
      break;
    }
    const chunk = fromBase64(b64);
    parts.push(chunk);
    if (chunk.length < 2 ** 20) break;
  }
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  return utf8(all);
}

/** Les fichiers qui ne sont plus que sur le disque dur (chemin en minuscules), ou null sans liste. */
export async function readSoloList(): Promise<Map<string, PcHash> | null> {
  const text = await readShareText(SOLO_LIST);
  return text == null ? null : parseHashList(text);
}

export type Preview = Omit<Comparison, 'index' | 'found' | 'entries' | 'uploads' | 'twins'> & {
  missing: MediaItem[];
  missingBytes: number;
  total: number;
  encrypted: boolean;
  /** Place libre et taille du disque du PC (octets, -1 : inconnu). */
  space: { free: number; total: number };
};

/** La comparaison seule, pour l'accueil : « 120 déjà sur le PC, il manque ces 30 ». */
export async function preview(opts: Selection & { password: string }): Promise<Preview> {
  let info: Awaited<ReturnType<typeof connect>>;
  let cmp: Comparison;
  for (;;) {
    // Pas pendant une sauvegarde ou une vérification : on attend qu'elle finisse.
    while (longOp) await longOp.catch(() => {});
    stopRequested = false; // un « Arrêter » d'avant ne doit pas couper la comparaison
    Pg.resetCancel();
    try {
      info = await connect(opts.pc, opts.password);
      cmp = await compareWithPc(opts, () => {});
      break;
    } catch (e) {
      // Coupée par l'Arrêter d'une vérification partie entre-temps : on recommence après elle.
      if (errorCode(e) === 'CANCELLED' && longOp) continue;
      throw e;
    }
  }
  await patchIndex(opts.pc.id, { set: cmp.found }); // ce qu'on a vu sur le PC sert aussi à l'anneau
  const missing = cmp.uploads.map((e) => e.item);
  // Un PC qui ne dit pas sa place libre : on ne sait pas, ce n'est pas une erreur.
  const space = await Pg.shareSpace().catch(() => ({ free: -1, total: -1 }));
  const { index: _i, found: _f, entries: _e, uploads: _u, twins: _t, ...rest } = cmp;
  return {
    ...rest,
    missing,
    missingBytes: missing.reduce((n, m) => n + m.size, 0),
    total: cmp.already + missing.length,
    encrypted: info.encrypted,
    space,
  };
}

export function runBackup(opts: Selection & { password: string; onProgress: (p: Progress) => void }): Promise<BackupResult> {
  // L'écran d'attente tout de suite, même si une vérification doit d'abord finir.
  opts.onProgress({ ...emptyProgress('connect'), detail: longOp ? t.waitOther : t.connectTo(opts.pc.name || opts.pc.host) });
  return exclusive(() => runBackupNow(opts));
}

async function runBackupNow(
  opts: Selection & { password: string; onProgress: (p: Progress) => void },
): Promise<BackupResult> {
  const { pc, lang } = opts;
  // Chaque étape avant l'envoi s'affiche aussi dans la notification (écran éteint).
  let shownPhase: Phase = 'connect';
  const onProgress = (q: Progress) => {
    opts.onProgress(q);
    if (q.phase !== shownPhase && q.phase !== 'send' && q.phase !== 'done') {
      shownPhase = q.phase;
      Pg.updateTransferService(t.phase[q.phase], 0, 0, t.notifTitle);
    }
  };
  stopRequested = false;
  Pg.resetCancel();
  const started = Date.now();
  const p = emptyProgress('connect');
  p.detail = t.connectTo(pc.name || pc.host);
  const errors: string[] = [];
  onProgress({ ...p });

  // Service de premier plan dès le départ : écran éteint, même la connexion et la comparaison
  // continuent, avec la notification et son bouton Arrêter.
  Pg.startTransferService(t.notifTitle, t.phase.connect, t.stop);
  let stopReason = '';
  const stopSub = Pg.addListener('onStopRequested', (e) => {
    if (e?.owner && e.owner !== t.notifTitle) return;
    stopReason = e?.reason ?? '';
    stop();
  });
  Pg.holdWifi(true);
  let lastNotif = 0;
  const notify = (force = false) => {
    const now = Date.now();
    if (!force && now - lastNotif < 1000) return;
    lastNotif = now;
    Pg.updateTransferService(
      t.notifProgress(p.doneFiles, p.totalFiles, humanBytes(p.speed, lang)),
      p.totalBytes ? Math.round((p.doneBytes / p.totalBytes) * 1000) : 0,
      1000,
      t.notifTitle,
    );
  };
  let finalText = '';
  try {
    const info = await connect(pc, opts.password);
    p.phase = 'scan';
    p.detail = undefined;
    onProgress({ ...p });
    let scanned = 0;
    const cmp = await compareWithPc(
      opts,
      (detail, done, total) =>
        onProgress({ ...p, phase: 'compare', detail, stepDone: done, stepTotal: total }),
      (n) => {
        scanned = n;
        onProgress({ ...p, phase: 'compare', detail: t.galleryCount(n) });
      },
    );
    const { index } = cmp;
    const uploads = cmp.uploads;
    // Ce qu'on apprend pendant l'envoi, enregistré par petits lots sur la dernière version.
    let pending: CopyIndex = { ...cmp.found };
    // `md5` et `mod` : seulement pour un fichier que cette sauvegarde vient d'envoyer.
    const remember = (id: string, path: string, size: number, md5?: string, mod?: number) => {
      const entry = md5 ? { path, size, md5, mod } : { path, size };
      index[id] = entry;
      pending[id] = entry;
    };
    const flush = async () => {
      const batch = pending;
      pending = {};
      await patchIndex(pc.id, { set: batch });
    };
    // Les noms que les envois de cette sauvegarde vont prendre, par dossier : un fichier qui doit
    // changer de nom en route n'en prend jamais un déjà promis à un autre.
    const reserved = new Map<string, Set<string>>();
    const reserve = (folder: string, name: string) => {
      const set = reserved.get(folder) ?? new Set<string>();
      set.add(name.toLowerCase());
      reserved.set(folder, set);
    };
    for (const u of uploads) reserve(u.folder, u.remoteName);
    // Les jumeaux d'un envoi (même fichier dans un autre album) : sur le PC dès qu'il y est.
    const twinsOf = (planned: string, target: string) => {
      for (const tw of cmp.twins.get(planned.toLowerCase()) ?? []) {
        p.skipped++;
        remember(tw.id, target, tw.size);
      }
    };
    p.skipped = cmp.already;
    p.totalFiles = uploads.length;
    p.totalBytes = uploads.reduce((s, e) => s + e.item.size, 0);
    // Les dossiers des mois, créés avant le premier envoi.
    const newFolders = [...new Set(uploads.map((e) => e.folder))];
    let made = 0;
    p.phase = 'prepare';
    p.detail = t.prepareFolders(0, newFolders.length);
    onProgress({ ...p, stepDone: 0, stepTotal: newFolders.length });
    await pool(newFolders, 4, async (f) => {
      await again(() => Pg.mkdirs(joinPath(pc.folder, f)));
      made++;
      onProgress({ ...p, detail: t.prepareFolders(made, newFolders.length), stepDone: made, stepTotal: newFolders.length });
    });
    p.phase = 'send';
    p.detail = undefined;
    onProgress({ ...p });

    const live = new Map<string, Live>();
    let finishedBytes = 0; // fichiers terminés (envoyés ou pas)
    let networkBytes = 0; // fichiers vraiment envoyés
    const meter = speedMeter();
    let lastEmit = 0;
    const emit = (force = false) => {
      const now = Date.now();
      if (!force && now - lastEmit < 250) return;
      lastEmit = now;
      let inFlight = 0;
      live.forEach((v) => (inFlight += v.bytes));
      p.doneBytes = finishedBytes + inFlight;
      p.speed = meter(networkBytes + inFlight);
      p.eta = p.speed > 1024 ? (p.totalBytes - p.doneBytes) / p.speed : 0;
      p.live = [...live.values()].map((v) => ({ ...v }));
      onProgress({ ...p });
      notify();
    };
    const sub = Pg.addListener('onProgress', (ev) => {
      const t = live.get(ev.id);
      if (t) {
        t.bytes = ev.bytes;
        emit();
      }
    });

    let cancelled = false;
    let sinceSave = 0;
    let lastSave = Date.now();
    try {
      await pool(uploads, PARALLEL, async (e, i) => {
        const id = String(i);
        live.set(id, { id, name: e.item.name, uri: e.item.uri, size: e.item.size, bytes: 0, video: e.item.video });
        // Pas d'affichage forcé par fichier : avec des centaines de petites photos par seconde,
        // l'écran se redessinerait sans arrêt. Quatre fois par seconde suffisent.
        emit();
        try {
          let target = joinPath(pc.folder, e.folder, e.remoteName);
          const planned = target;
          let sent: { md5?: string };
          try {
            sent = await again(() => Pg.upload(e.item.uri, target, e.item.size, id, sourceKey(e.item)));
          } catch (err) {
            if (errorCode(err) !== 'EXISTS') throw err;
            // Ce nom est déjà pris sur le PC : si c'est ce fichier (même taille, lue sur le
            // fichier lui-même), il est déjà là. Sinon on relit le dossier pour un nom libre.
            const [onPc] = await again(() => Pg.statFiles([target]));
            if (onPc === e.item.size) {
              p.skipped++;
              remember(e.item.id, target, e.item.size);
              twinsOf(planned, target);
              return;
            }
            const fresh = folderState((await again(() => Pg.list(joinPath(pc.folder, e.folder)))).filter((x) => !x.dir));
            upsertRemote(fresh, { name: e.remoteName, size: onPc });
            for (const name of reserved.get(e.folder) ?? []) {
              // taille impossible : un nom promis n'est jamais pris pour « déjà là »
              if (!fresh.names.has(name)) addToFolder(fresh, { name, size: -2 });
            }
            const d = decide(e.item.name, e.item.size, fresh);
            target = joinPath(pc.folder, e.folder, d.remoteName);
            if (d.action === 'skip') {
              p.skipped++;
              remember(e.item.id, target, e.item.size);
              twinsOf(planned, target);
              return;
            }
            reserve(e.folder, d.remoteName);
            sent = await again(() => Pg.upload(e.item.uri, target, e.item.size, id, sourceKey(e.item)));
          }
          p.uploaded++;
          networkBytes += e.item.size;
          remember(e.item.id, target, e.item.size, sent.md5 || undefined, e.item.modified);
          twinsOf(planned, target);
          // Écrit de temps en temps (une coupure ne fait perdre que ça), sans faire attendre
          // l'envoi suivant : l'index d'une grosse galerie pèse plusieurs Mo.
          if (++sinceSave >= 200 || Date.now() - lastSave > 20_000) {
            sinceSave = 0;
            lastSave = Date.now();
            flush().catch(() => {});
          }
        } catch (err) {
          if (errorCode(err) === 'CANCELLED' || stopRequested) {
            cancelled = true;
          } else {
            p.failed++;
            errors.push(`${e.item.name} : ${errorMessage(err)}`);
          }
        } finally {
          live.delete(id);
          finishedBytes += e.item.size;
          p.doneFiles++;
          emit();
        }
      });
    } finally {
      sub.remove();
      await flush();
    }
    emit(true); // les derniers chiffres, exacts

    cancelled = cancelled || stopRequested;
    p.phase = 'done';
    p.live = [];
    onProgress({ ...p });
    const limit = stopReason === 'timeout' ? t.stoppedTimeout : stopReason === 'background' ? t.stoppedBackground : '';
    if (limit) errors.unshift(limit);
    finalText = cancelled ? limit || t.stopped : t.result(p.uploaded, p.skipped, p.failed);
    return {
      uploaded: p.uploaded,
      skipped: p.skipped,
      failed: p.failed,
      cancelled,
      bytes: networkBytes,
      seconds: (Date.now() - started) / 1000,
      errors,
      encrypted: info.encrypted,
    };
  } finally {
    Pg.holdWifi(false);
    stopSub.remove();
    Pg.stopTransferService(t.notifTitle, finalText);
  }
}

// ---------------------------------------------------------------- Libérer de la place

/** `md5` : l'empreinte prise à l'envoi, si l'original n'a pas changé depuis. */
export type FreeCandidate = { item: MediaItem; path: string; md5?: string };

export function dateOf(m: MediaItem): number {
  return m.taken > 0 ? m.taken : m.modified;
}

/** Ce qui est sur le PC d'après les sauvegardes passées, plus vieux que `olderThanDays`. */
export async function findFreeCandidates(pcId: string, albumIds: string[], kinds: Kinds, olderThanDays: number): Promise<FreeCandidate[]> {
  const [items, index] = await Promise.all([sourceItems(albumIds, kinds), loadIndex(pcId)]);
  const cutoff = Date.now() - olderThanDays * 86400e3;
  return items
    .filter((m) => index[m.id] && index[m.id].size === m.size && dateOf(m) < cutoff)
    .map((m) => {
      const k = index[m.id];
      // Original retouché depuis l'envoi (autre date) : on relit les deux, comme avant.
      const md5 = k.md5 && k.mod === m.modified ? k.md5 : undefined;
      return { item: m, path: k.path, md5 };
    });
}

/**
 * Relit chaque copie sur le PC et la compare (MD5) à l'original : à l'empreinte prise pendant
 * l'envoi quand l'original n'a pas changé depuis, sinon à l'original relu sur le téléphone.
 */
type VerifyOpts = {
  pc: PcSettings;
  password: string;
  candidates: FreeCandidate[];
  onProgress: (p: Progress) => void;
  /** Empreintes calculées par le PC (chemin en minuscules) : une copie qui y figure n'est pas relue. */
  pcHashes?: Map<string, { md5: string; size: number }> | null;
  /**
   * Fichiers qui ne sont plus que sur le disque dur, avec l'empreinte relue par le PC avant de les
   * retirer : même empreinte que l'original pris à l'envoi, même taille, la copie est bonne.
   */
  diskSolo?: Map<string, { md5: string; size: number }> | null;
};
/** `different` : copie différente ; `missing` : plus à sa place sur le PC ; `errors` : lecture impossible. */
type VerifyResult = { same: FreeCandidate[]; different: string[]; missing: string[]; errors: string[]; cancelled: boolean };

export function verifyCandidates(opts: VerifyOpts): Promise<VerifyResult> {
  return exclusive(() => verifyNow(opts));
}

async function verifyNow(opts: VerifyOpts): Promise<VerifyResult> {
  stopRequested = false;
  Pg.resetCancel();
  // Relire des Go de vidéos prend du temps : elle aussi continue écran éteint.
  Pg.startTransferService(t.notifVerifyTitle, t.phase.connect, t.stop);
  const stopSub = Pg.addListener('onStopRequested', (e) => (!e?.owner || e.owner === t.notifVerifyTitle) && stop());
  Pg.holdWifi(true);
  let finalText = '';
  const p = emptyProgress('verify');
  p.totalFiles = opts.candidates.length;
  p.totalBytes = opts.candidates.reduce((s, c) => s + c.item.size, 0);
  const meter = speedMeter();
  const same: FreeCandidate[] = [];
  const different: string[] = [];
  const missing: string[] = [];
  const errors: string[] = [];
  opts.onProgress({ ...p });
  let lastNotif = 0;
  let lastShown = 0;
  try {
    await connect(opts.pc, opts.password);
    // Le PC a déjà calculé l'empreinte de sa copie, et on a celle de l'original prise à l'envoi :
    // même empreinte, même taille, c'est la même photo, sans tout relire par le Wi-Fi. La liste
    // peut quand même dater de quelques minutes : la copie doit encore être là, à la même taille
    // (une requête par fichier, sans lecture). Sinon (pas d'empreinte, différente, copie partie
    // ou changée), on relit la copie comme avant : jamais de conclusion sur la seule foi de la liste.
    const listed = opts.candidates.filter((c) => {
      const known = c.md5 ? opts.pcHashes?.get(c.path.toLowerCase()) : undefined;
      return !!known && known.size === c.item.size && known.md5 === c.md5!.toLowerCase();
    });
    const trusted = new Set<FreeCandidate>();
    for (const c of opts.candidates) {
      const solo = c.md5 ? opts.diskSolo?.get(c.path.toLowerCase()) : undefined;
      if (solo && solo.size === c.item.size && solo.md5 === c.md5!.toLowerCase()) trusted.add(c);
    }
    if (listed.length) {
      // Échec ou Arrêter pendant ce contrôle : rien n'est cru, tout est relu (ou arrêté) plus bas.
      const sizes = await statInBatches(listed.map((c) => c.path), () => {}).catch(() => [] as number[]);
      listed.forEach((c, i) => sizes[i] === c.item.size && trusted.add(c));
    }
    await pool(opts.candidates, PARALLEL, async (c) => {
      try {
        const r = trusted.has(c)
          ? { same: true, missing: false }
          : await again(() => Pg.verify(c.item.uri, c.path, c.item.size, c.md5 ?? ''));
        if (r.same) same.push(c);
        else if (r.missing) missing.push(c.item.name);
        else different.push(c.item.name);
      } catch (err) {
        if (errorCode(err) !== 'CANCELLED') errors.push(`${c.item.name} : ${errorMessage(err)}`);
      }
      p.doneFiles++;
      p.doneBytes += c.item.size;
      p.speed = meter(p.doneBytes);
      p.eta = p.speed > 1024 ? (p.totalBytes - p.doneBytes) / p.speed : 0;
      p.live = [{ id: c.item.id, name: c.item.name, uri: c.item.uri, size: c.item.size, bytes: c.item.size, video: c.item.video }];
      const now = Date.now();
      if (now - lastShown > 250 || p.doneFiles === p.totalFiles) {
        lastShown = now;
        opts.onProgress({ ...p });
      }
      if (now - lastNotif > 1000) {
        lastNotif = now;
        Pg.updateTransferService(
          t.notifProgress(p.doneFiles, p.totalFiles, humanBytes(p.speed, phoneLang)),
          p.totalBytes ? Math.round((p.doneBytes / p.totalBytes) * 1000) : 0,
          1000,
          t.notifVerifyTitle,
        );
      }
    });
    finalText = stopRequested ? t.stopped : same.length ? t.notifVerifyDone(same.length) : '';
  } finally {
    Pg.holdWifi(false);
    stopSub.remove();
    Pg.stopTransferService(t.notifVerifyTitle, finalText);
  }
  return { same, different, missing, errors, cancelled: stopRequested };
}

/**
 * Android ou iOS demandent eux-mêmes la confirmation, puis mettent à la corbeille (30 jours).
 * Renvoie ce qui est vraiment parti : sur iPhone, une photo dont un fichier n'a pas été vérifié
 * (ou une rafale incomplète) reste sur le téléphone, et doit rester connue comme « sur le PC ».
 */
export async function moveToTrash(pcId: string, verified: FreeCandidate[]): Promise<FreeCandidate[]> {
  const removed = new Set(await Pg.removeFromPhone(verified.map((c) => c.item.uri), true));
  const gone = verified.filter((c) => removed.has(c.item.uri));
  await patchIndex(pcId, { del: gone.map((c) => c.item.id) });
  return gone;
}

/**
 * Le QR du PC préparé : on se connecte, on vérifie que c'est bien ce PC qui répond à l'adresse,
 * on teste l'écriture. Renvoie le PC prêt à enregistrer (le mot de passe est celui du code).
 * Un refus du mot de passe veut dire ici un code périmé (le fichier du PC relancé en donne un
 * nouveau) ou le compte bloqué par Windows après trop d'essais, pas une affaire de compte Microsoft.
 */
export async function pairFromCode(
  p: Pairing,
  opts: { id: string; encrypt: boolean; lang: Lang },
): Promise<{ pc: PcSettings; encrypted: boolean; info: LoginInfo }> {
  try {
    return await pairFromCodeOnce(p, opts);
  } catch (e) {
    const code = errorCode(e);
    if (code === 'AUTH' || (code === 'SMB' && /STATUS_(LOGON_FAILURE|ACCOUNT_LOCKED_OUT)/.test(String((e as Error)?.message)))) {
      throw Object.assign(new Error(t.err.authQr), { code: 'QR_AUTH' });
    }
    throw e;
  }
}

async function pairFromCodeOnce(
  p: Pairing,
  opts: { id: string; encrypt: boolean; lang: Lang },
): Promise<{ pc: PcSettings; encrypted: boolean; info: LoginInfo }> {
  const info = await Pg.login({ host: p.host, share: '', user: p.user, password: p.password, encrypt: opts.encrypt, identity: '' });
  if (p.name && info.identity && info.identity.toUpperCase() !== p.name.toUpperCase()) {
    throw Object.assign(new Error(t.scanOtherPc(p.name, info.identity)), { code: 'QR_OTHER_PC' });
  }
  // Un PC qui ne sait pas chiffrer : on le dit (le réglage suit), jamais de repli caché.
  const canEncrypt = !(info.dialect && !info.encrypted);
  const identity = info.identity ?? p.name;
  const pc: PcSettings = {
    ...emptySettings,
    id: opts.id,
    host: p.host,
    name: p.name || p.host,
    share: p.share,
    folder: joinPath(p.folder),
    user: p.user,
    encrypt: opts.encrypt && canEncrypt,
    lang: opts.lang,
    identity,
  };
  const connected = await Pg.connect({ host: pc.host, share: pc.share, user: pc.user, password: p.password, encrypt: pc.encrypt, identity });
  await Pg.testWrite(pc.folder);
  return { pc, encrypted: connected.encrypted, info };
}

/**
 * Le PC ne répond plus à son adresse : la box lui en a peut-être donné une autre. On le cherche
 * sur le Wi-Fi par le nom qu'il annonce (retenu à l'appairage) et on renvoie sa nouvelle adresse,
 * ou null. La connexion contrôle de toute façon ce nom avant d'envoyer le mot de passe.
 */
export async function relocate(pc: PcSettings): Promise<string | null> {
  if (!canRelocate(pc.host, pc.identity)) return null;
  return movedTo(await Pg.discover().catch(() => []), pc.host, pc.identity ?? '');
}

export async function speedTest(pc: PcSettings, password: string, onBytes: (b: number) => void) {
  // Un Arrêter d'avant (sauvegarde, ou un outil du PC quitté) laissait le drapeau levé : le test
  // s'arrêtait aussitôt.
  resetStop();
  await connect(pc, password);
  const sub = Pg.addListener('onProgress', (e) => {
    if (e.id === 'speed') onBytes(e.bytes);
  });
  try {
    return await Pg.speedTest(pc.folder, 128);
  } finally {
    sub.remove();
  }
}
