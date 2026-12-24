// Les outils qui regardent ce qui est déjà sur le PC : doublons, vérification des copies, bilan
// du disque dur externe, et photos ramenées sur le téléphone.

import { connect, readSoloList } from './engine';
import { DISK_LIST, HASH_LIST, parseHashList, type PcHash, DISK_REPORT, DISK_REQUEST, diskRequest, parseDiskList, parseDiskReport, watcherStale, type DiskMode, type DiskReport } from './diskReport';
import { fromBase64, rotationFromHead, takenFromHead, thumbnailFromHead, toBase64, utf8, utf8Encode } from './exif';
import { forgetGallery } from './gallery';
import {
  folderFor,
  groupPcFolders,
  isMediaName,
  joinPath,
  monthOfFolder,
  quarantinePath,
  recommendKeep,
  retryOnce,
  sortShots,
  yearMonthFromName,
  type DupReason,
  type FolderGroup,
  type Lang,
  type Sorting,
} from './logic';
import { shortMonth, t } from './i18n';
import { errorCode, errorMessage, Pg } from './native';
import { loadIndex, patchIndex, type CopyIndex, type PcSettings } from './store';

let stopRequested = false;

export function stopTools(): void {
  stopRequested = true;
  Pg.cancel();
}

function begin() {
  stopRequested = false;
  Pg.resetCancel();
}

/**
 * Une opération longue (relire tout le PC, ramener des vidéos) continue écran éteint, avec la
 * notification et son bouton Arrêter, comme une sauvegarde.
 */
export async function inBackground<T>(title: string, fn: () => Promise<T>): Promise<T> {
  Pg.startTransferService(title, t.tools.working, t.stop);
  const sub = Pg.addListener('onStopRequested', (e) => (!e?.owner || e.owner === title) && stopTools());
  Pg.holdWifi(true);
  try {
    return await fn();
  } finally {
    Pg.holdWifi(false);
    sub.remove();
    Pg.stopTransferService(title, '');
  }
}

const cancelled = () => Object.assign(new Error('Arrêté'), { code: 'CANCELLED' });

/** Une coupure en route : un nouvel essai, sur une connexion neuve. */
const again = <T>(op: () => Promise<T>) => retryOnce(op, (e) => errorCode(e) === 'CONNECTION' && !stopRequested);

async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (!stopRequested) {
      const i = next++;
      if (i >= items.length) return;
      await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
}

export type { DiskReport } from './diskReport';

export type PcFile = { path: string; name: string; size: number };

export type ToolProgress = { done: number; total: number; detail?: string };

const VIDEO_EXT = /\.(mp4|mov|m4v|3gp|3g2|mkv|webm|avi)$/i;
export const isVideo = (name: string) => VIDEO_EXT.test(name);

/** Ce que l'appli et la synchro laissent sur le PC et qui n'est pas une photo. */
const technical = (name: string) => /\.part$/i.test(name) || name.startsWith('.pixelguard');

/** Tout ce qu'il y a sous `root` (4 dossiers lus à la fois), sans « _Doublons » ni fichiers techniques. */
async function scanTree(root: string, onDetail: (d: string) => void): Promise<PcFile[]> {
  const files: PcFile[] = [];
  let queue = [root];
  let seen = 0;
  while (queue.length && !stopRequested) {
    const next: string[] = [];
    await pool(queue, 4, async (dir) => {
      const entries = await again(() => Pg.list(dir));
      for (const e of entries) {
        if (e.dir) {
          if (!/^_doublons$/i.test(e.name) && !e.name.startsWith('.')) next.push(joinPath(dir, e.name));
        } else if (!technical(e.name)) {
          files.push({ path: joinPath(dir, e.name), name: e.name, size: e.size });
        }
      }
      onDetail(String(++seen));
    });
    queue = next;
  }
  if (stopRequested) throw cancelled();
  return files;
}

/** Fichier absent : null sur Android, erreur NOT_FOUND sur iPhone. Les deux donnent null ici. */
async function orNull<T>(op: () => Promise<T | null>): Promise<T | null> {
  try {
    return await again(op);
  } catch (e) {
    if (errorCode(e) === 'NOT_FOUND') return null;
    throw e;
  }
}

const readRemote = (path: string, offset: number, length: number) => orNull(() => Pg.readRemote(path, offset, length));
const remoteMd5 = (path: string, size: number) => orNull(() => Pg.remoteMd5(path, size));

async function readHead(path: string, length = 128 * 1024): Promise<Uint8Array | null> {
  const b64 = await readRemote(path, 0, length);
  return b64 == null ? null : fromBase64(b64);
}

// ---------------------------------------------------------------- doublons

export type DupGroup = {
  md5: string;
  size: number;
  files: PcFile[];
  /** Le chemin recommandé, et pourquoi. */
  keep: string;
  reason: DupReason;
  /** Date de prise de vue lue dans le fichier, 0 si inconnue. */
  taken: number;
};

/**
 * Les fichiers identiques rangés à plusieurs endroits sous le dossier de ce téléphone. On ne relit
 * (MD5) que les fichiers qui ont la même taille qu'un autre : le reste ne peut pas être en double.
 */
export async function findDuplicates(opts: {
  pc: PcSettings;
  password: string;
  sorting: Sorting;
  lang: Lang;
  onProgress: (p: ToolProgress & { phase: 'list' | 'hash' }) => void;
}): Promise<DupGroup[]> {
  begin();
  const { pc } = opts;
  await connect(pc, opts.password);
  const files = await scanTree(pc.folder, (d) => opts.onProgress({ phase: 'list', done: Number(d), total: 0 }));
  const bySize = new Map<number, PcFile[]>();
  for (const f of files) {
    if (f.size <= 0) continue;
    const list = bySize.get(f.size);
    if (list) list.push(f);
    else bySize.set(f.size, [f]);
  }
  const candidates = [...bySize.values()].filter((l) => l.length > 1).flat();
  const total = candidates.reduce((n, f) => n + f.size, 0);
  let done = 0;
  const md5Of = new Map<string, string>();
  opts.onProgress({ phase: 'hash', done, total });
  await pool(candidates, 3, async (f) => {
    const md5 = await remoteMd5(f.path, f.size);
    if (md5 && !md5.includes(':')) md5Of.set(f.path, md5);
    done += f.size;
    opts.onProgress({ phase: 'hash', done, total, detail: f.name });
  });
  if (stopRequested) throw cancelled();

  const groups = new Map<string, PcFile[]>();
  for (const f of candidates) {
    const md5 = md5Of.get(f.path);
    if (!md5) continue;
    const key = `${md5}|${f.size}`;
    const list = groups.get(key);
    if (list) list.push(f);
    else groups.set(key, [f]);
  }
  const lang = pc.lang ?? opts.lang;
  const out: DupGroup[] = [];
  const found = [...groups].filter(([, list]) => list.length > 1);
  let dated = 0;
  // La date de chaque groupe (128 Ko lus) : quatre à la fois, avec l'avancement et Arrêter, au
  // lieu d'un écran figé à 100 % sur des milliers de groupes.
  await pool(found, 4, async ([key, list]) => {
    // Les copies sont identiques : un seul début de fichier suffit pour la date.
    const head = await readHead(list[0].path).catch(() => null);
    const taken = (head && takenFromHead(head)) || 0;
    const fromName = list.map((f) => yearMonthFromName(f.name)).find(Boolean);
    let expected: string | null = null;
    if (taken || fromName) {
      const item = { name: list[0].name, taken, modified: taken, video: isVideo(list[0].name) };
      expected = joinPath(pc.folder, folderFor(item, opts.sorting, lang));
    }
    const { keep, reason } = recommendKeep(list, expected);
    out.push({ md5: key.split('|')[0], size: list[0].size, files: list, keep, reason, taken });
    opts.onProgress({ phase: 'hash', done: total, total, detail: t.tools.dupsDating(++dated, found.length) });
  });
  if (stopRequested) throw cancelled();
  return out.sort((a, b) => b.size - a.size || a.files[0].path.localeCompare(b.files[0].path));
}

/**
 * Range les copies écartées dans « _Doublons » (même chemin relatif), sans rien effacer. Les
 * copies que l'index connaissait sous un chemin déplacé pointent ensuite sur celle gardée.
 */
export async function moveDuplicates(opts: {
  pc: PcSettings;
  password: string;
  choices: { group: DupGroup; keep: string }[];
  onProgress: (p: ToolProgress) => void;
}): Promise<{ moved: number; bytes: number; errors: string[] }> {
  begin();
  const { pc } = opts;
  await connect(pc, opts.password);
  const moves = opts.choices.flatMap(({ group, keep }) =>
    group.files.filter((f) => f.path !== keep).map((f) => ({ f, keep })),
  );
  const movedTo = new Map<string, string>();
  const errors: string[] = [];
  let moved = 0;
  let bytes = 0;
  for (const { f, keep } of moves) {
    if (stopRequested) break;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          await again(() => Pg.move(f.path, quarantinePath(pc.folder, f.path, attempt)));
          break;
        } catch (e) {
          if (errorCode(e) !== 'EXISTS' || attempt >= 20) throw e;
        }
      }
      movedTo.set(f.path.toLowerCase(), keep);
      moved++;
      bytes += f.size;
    } catch (e) {
      errors.push(`${f.name} : ${errorMessage(e)}`);
    }
    opts.onProgress({ done: moved + errors.length, total: moves.length, detail: f.name });
  }
  if (movedTo.size) {
    const index = await loadIndex(pc.id);
    const set: CopyIndex = {};
    for (const [id, entry] of Object.entries(index)) {
      const keep = movedTo.get(entry.path.toLowerCase());
      if (keep) set[id] = { ...entry, path: keep };
    }
    await patchIndex(pc.id, { set });
  }
  return { moved, bytes, errors };
}

// ---------------------------------------------------------------- vérification des copies

export type CheckResult = {
  checked: number;
  ok: number;
  /** Copies introuvables sur le PC. */
  missing: string[];
  /** Copies dont le contenu ne correspond plus à l'empreinte prise à l'envoi. */
  damaged: string[];
  /** Copies sans empreinte (envoyées avant la 0.4.0, ou trouvées sur le PC) : pas vérifiables ainsi. */
  noPrint: number;
  cancelled: boolean;
};

/** Relit chaque copie envoyée par l'appli et la compare au MD5 pris pendant l'envoi. */
export async function checkCopies(opts: {
  pc: PcSettings;
  password: string;
  onProgress: (p: ToolProgress) => void;
}): Promise<CheckResult> {
  begin();
  const { pc } = opts;
  await connect(pc, opts.password);
  const index = await loadIndex(pc.id);
  const all = Object.values(index);
  const withPrint = all.filter((e) => e.md5);
  const total = withPrint.reduce((n, e) => n + e.size, 0);
  const r: CheckResult = { checked: 0, ok: 0, missing: [], damaged: [], noPrint: all.length - withPrint.length, cancelled: false };
  let done = 0;
  opts.onProgress({ done, total });
  await pool(withPrint, 3, async (e) => {
    const name = e.path.slice(e.path.lastIndexOf('/') + 1);
    try {
      const md5 = await remoteMd5(e.path, e.size);
      if (md5 == null) r.missing.push(e.path);
      else if (md5 === e.md5) r.ok++;
      else r.damaged.push(e.path);
      r.checked++;
    } catch (err) {
      if (errorCode(err) !== 'CANCELLED') r.damaged.push(`${e.path} : ${errorMessage(err)}`);
    }
    done += e.size;
    opts.onProgress({ done, total, detail: name });
  });
  r.cancelled = stopRequested;
  return r;
}

// ---------------------------------------------------------------- disque dur externe

let lastReport: { pcId: string; at: number; report: DiskReport | null } | null = null;

/**
 * Le bilan du disque dur, ou null si la surveillance n'est pas installée sur ce PC. Gardé 1 min,
 * sauf `fresh` (l'écran du disque le relit pendant une copie ou après une demande).
 */
export async function readDiskReport(pc: PcSettings, password: string, fresh = false): Promise<DiskReport | null> {
  if (!fresh && lastReport && lastReport.pcId === pc.id && Date.now() - lastReport.at < 60_000) return lastReport.report;
  await connect(pc, password);
  const b64 = await readRemote(DISK_REPORT, 0, 1 << 20);
  const report = b64 ? parseDiskReport(utf8(fromBase64(b64))) : null;
  lastReport = { pcId: pc.id, at: Date.now(), report };
  return report;
}

/**
 * Les fichiers du PC qui sont aussi sur le disque dur (chemins en minuscules), lus par morceaux de
 * 1 Mo, ou null si la tâche n'a pas encore écrit la liste.
 */
export async function readDiskList(pc: PcSettings, password: string): Promise<Set<string> | null> {
  await connect(pc, password);
  const text = await readRemoteText(DISK_LIST);
  return text == null ? null : parseDiskList(text);
}

/** Un fichier texte de la racine du partage, lu par morceaux de 1 Mo (64 Mo au plus), ou null. */
async function readRemoteText(name: string): Promise<string | null> {
  const parts: Uint8Array[] = [];
  for (let offset = 0; offset < 64 * 2 ** 20; offset += 2 ** 20) {
    const b64 = await readRemote(name, offset, 2 ** 20);
    if (b64 == null) {
      if (!offset) return null;
      break;
    }
    const chunk = fromBase64(b64);
    parts.push(chunk);
    if (chunk.length < 2 ** 20) break;
  }
  return utf8(concat(parts));
}

/**
 * Les empreintes que la tâche du PC a calculées (chemin en minuscules → MD5 et taille), ou null
 * sans tâche ni liste. « Libérer de la place » s'en sert pour ne pas relire chaque copie.
 */
export async function readHashList(pc: PcSettings, password: string): Promise<Map<string, PcHash> | null> {
  // La liste n'est tenue à jour que tant que la tâche du PC tourne : si elle n'a pas donné signe
  // de vie depuis 10 minutes, la liste peut dater (dossiers déplacés, copies effacées depuis), on
  // l'ignore et chaque copie est relue comme avant.
  const report = await readDiskReport(pc, password, true);
  if (!report?.watcher || watcherStale(report)) return null;
  const text = await readRemoteText(HASH_LIST);
  return text == null ? null : parseHashList(text);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Place libre sur le PC (octets, -1 : inconnu). */
export async function pcSpace(): Promise<{ free: number; total: number }> {
  try {
    return await Pg.shareSpace();
  } catch {
    return { free: -1, total: -1 };
  }
}

/** Dépose une demande pour la tâche du PC : copier sur ce disque, dans ce dossier, ou arrêter. */
export async function requestDisk(
  pc: PcSettings,
  password: string,
  r: Parameters<typeof diskRequest>[0],
): Promise<void> {
  await connect(pc, password);
  await again(() => Pg.writeRemote(DISK_REQUEST, toBase64(utf8Encode(diskRequest(r)))));
  lastReport = null;
}

/** Où va la sauvegarde d'après le bilan (une tâche d'avant la 0.9.5 ne connaît que la pause). */
export function reportMode(report: DiskReport): DiskMode {
  return report.mode ?? (report.paused ? 'pc' : 'both');
}

// Le choix qu'on vient de faire, le temps que la tâche du PC le prenne en compte (elle passe
// chaque minute) : l'accueil et l'écran du choix montrent celui-là d'ici là.
let wantedMode: DiskMode | null = null;

export function shownMode(report: DiskReport): DiskMode {
  const now = reportMode(report);
  if (wantedMode === now) wantedMode = null;
  return wantedMode ?? now;
}

export async function setDiskMode(pc: PcSettings, password: string, report: DiskReport, mode: DiskMode): Promise<void> {
  // Tâche d'avant la 0.9.5 : seulement la pause (« disque dur seulement » n'est pas proposé).
  await requestDisk(pc, password, report.mode == null ? { action: mode === 'pc' ? 'pause' : 'resume' } : { action: 'mode', mode });
  wantedMode = mode;
}

/**
 * Les fichiers qui ne sont plus que sur le disque dur, ou null. Comme les empreintes, seulement si
 * la tâche du PC tourne : c'est elle qui retire de la liste ce qui a disparu du disque.
 */
export async function readDiskSolo(pc: PcSettings, password: string): Promise<Map<string, PcHash> | null> {
  const report = await readDiskReport(pc, password, true);
  if (!report?.watcher || watcherStale(report)) return null;
  return readSoloList();
}

/** Photos envoyées sur le PC depuis la dernière copie sur le disque, d'après l'historique. */
export function sentSince(report: DiskReport, runs: { at: number; uploaded: number }[]): number {
  const since = Date.parse(report.lastSync);
  if (!since) return 0;
  return runs.filter((r) => r.at > since).reduce((n, r) => n + r.uploaded, 0);
}

// ---------------------------------------------------------------- ramener sur le téléphone

export type PcDir = { dirs: string[]; files: PcFile[] };

export async function listPcDir(pc: PcSettings, password: string, dir: string): Promise<PcDir> {
  begin();
  await connect(pc, password);
  const entries = await again(() => Pg.list(dir));
  const dirs = entries
    .filter((e) => e.dir && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort((a, b) => (monthOfFolder(b) ?? 0) - (monthOfFolder(a) ?? 0) || a.localeCompare(b));
  const files = entries
    .filter((e) => !e.dir && !technical(e.name))
    .map((e) => ({ path: joinPath(dir, e.name), name: e.name, size: e.size }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { dirs, files };
}

/** Une vignette prête à montrer, et le quart de tour qui la remet droite. */
export type PcThumbnail = { uri: string; rotate: number };

const thumbs = new Map<string, PcThumbnail | null>();

/** La vignette rangée dans l'EXIF d'une photo du PC, en data URI (64 Ko lus), ou null. */
export async function pcThumbnail(path: string): Promise<PcThumbnail | null> {
  if (thumbs.has(path)) return thumbs.get(path) ?? null;
  let out: PcThumbnail | null = null;
  if (/\.(jpe?g)$/i.test(path)) {
    // Une lecture ratée (coupure d'un instant) n'est pas retenue : on réessaiera.
    const head = await readHead(path, 64 * 1024);
    const thumb = head ? thumbnailFromHead(head) : null;
    if (head && thumb) out = { uri: `data:image/jpeg;base64,${toBase64(thumb)}`, rotate: rotationFromHead(head) };
  }
  // 500 vignettes au plus en mémoire (environ 10 Mo) : les plus anciennes partent d'abord.
  if (thumbs.size >= 500) thumbs.delete(thumbs.keys().next().value as string);
  thumbs.set(path, out);
  return out;
}

/** Un fichier du PC à montrer en grand (vidéo : une image tirée vers 1 s). Renvoie son uri locale. */
export async function previewPcFile(pc: PcSettings, password: string, f: PcFile): Promise<string> {
  begin();
  await connect(pc, password);
  const r = await again(() => Pg.previewFile(f.path, f.size, isVideo(f.name)));
  return r.uri;
}

/** Ramène des fichiers du PC dans la galerie du téléphone, un par un. */
export async function restoreToPhone(opts: {
  pc: PcSettings;
  password: string;
  files: PcFile[];
  onProgress: (p: ToolProgress) => void;
}): Promise<{ done: number; errors: string[]; cancelled: boolean }> {
  begin();
  await connect(opts.pc, opts.password);
  const total = opts.files.reduce((n, f) => n + f.size, 0);
  let base = 0;
  let done = 0;
  const errors: string[] = [];
  const sub = Pg.addListener('onProgress', (e) => {
    if (e.id === 'restore') opts.onProgress({ done: base + e.bytes, total });
  });
  try {
    for (const f of opts.files) {
      if (stopRequested) break;
      opts.onProgress({ done: base, total, detail: f.name });
      try {
        await again(() => Pg.download(f.path, f.size, f.name, isVideo(f.name), 'restore'));
        done++;
      } catch (e) {
        if (errorCode(e) === 'CANCELLED') break;
        errors.push(`${f.name} : ${errorMessage(e)}`);
      }
      base += f.size;
    }
  } finally {
    sub.remove();
    // Les photos ramenées sont de nouveaux médias : la galerie sera relue.
    forgetGallery();
  }
  return { done, errors, cancelled: stopRequested };
}

// ---------------------------------------------------------------- photos du PC, mois par mois

/** Les photos de chaque dossier lu, pour ouvrir un mois sans relire le PC. */
const folderFiles = new Map<string, PcFile[]>();

const relOf = (root: string, dir: string) => (dir === root ? '' : root ? dir.slice(root.length).replace(/^\//, '') : dir);

/**
 * Les mois (et autres dossiers) qui ont des photos sur le PC, en lisant le dossier de sauvegarde
 * sur 4 niveaux au plus, 4 dossiers à la fois.
 */
export async function pcPhotoGroups(pc: PcSettings, password: string): Promise<FolderGroup[]> {
  begin();
  await connect(pc, password);
  const root = pc.folder;
  folderFiles.clear();
  const found: { rel: string; count: number }[] = [];
  let queue: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
  while (queue.length && !stopRequested) {
    const next: { dir: string; depth: number }[] = [];
    await pool(queue, 4, async ({ dir, depth }) => {
      const entries = await again(() => Pg.list(dir));
      const files = entries
        .filter((e) => !e.dir && !technical(e.name) && isMediaName(e.name))
        .map((e) => ({ path: joinPath(dir, e.name), name: e.name, size: e.size }));
      if (files.length) {
        folderFiles.set(dir, files);
        found.push({ rel: relOf(root, dir), count: files.length });
      }
      if (depth < 4) {
        for (const e of entries) {
          if (e.dir && !/^_doublons$/i.test(e.name) && !e.name.startsWith('.')) next.push({ dir: joinPath(dir, e.name), depth: depth + 1 });
        }
      }
    });
    queue = next;
  }
  if (stopRequested) throw cancelled();
  return groupPcFolders(found);
}

/** Les photos et vidéos d'un groupe, dans l'ordre où elles ont été prises. */
export async function groupFiles(pc: PcSettings, password: string, g: FolderGroup): Promise<PcFile[]> {
  const root = pc.folder;
  const all: PcFile[] = [];
  for (const rel of g.folders) {
    const dir = rel ? joinPath(root, rel) : root;
    let files = folderFiles.get(dir);
    if (!files) {
      await connect(pc, password);
      const entries = await again(() => Pg.list(dir));
      files = entries
        .filter((e) => !e.dir && !technical(e.name) && isMediaName(e.name))
        .map((e) => ({ path: joinPath(dir, e.name), name: e.name, size: e.size }));
      folderFiles.set(dir, files);
    }
    all.push(...files);
  }
  return sortShots(all);
}

/** Un fichier du PC prêt pour la télé (et pour le téléphone) : photo réduite, ou vidéo lue au fil de l'eau. */
export async function prepareForTv(pc: PcSettings, password: string, f: PcFile) {
  const prep = Pg.tvPrepare;
  if (!prep) throw Object.assign(new Error(t.err.unsupported), { code: 'UNSUPPORTED' });
  try {
    return await again(() => prep(f.path, f.size, isVideo(f.name)));
  } catch (e) {
    if (errorCode(e) !== 'NOT_CONNECTED') throw e;
    await connect(pc, password);
    return prep(f.path, f.size, isVideo(f.name));
  }
}

/**
 * Une vidéo du PC pour la télé : le téléphone la copie en entier (lue au fil de l'eau sur le PC,
 * elle saccadait), et la convertit si elle n'est pas sûre pour la télé. `onProgress` : octets.
 */
type Buffered = Awaited<ReturnType<NonNullable<typeof Pg.tvBufferVideo>>>;

/** Lancé, à suivre : le jeton de la vidéo, et si elle est convertie pour la télé. */
export type TvVideo = Buffered;

/**
 * Attend qu'une vidéo lancée par `start` (copie ou conversion en arrière-plan) soit prête en
 * entier avant d'aller sur la télé : lancée pendant la copie, la télé rattrapait la copie et
 * saccadait. On attend avec l'avancement à l'écran. `onProgress` : octets (ramenés à `size`).
 */
async function waitForTv(start: () => Promise<Buffered>, size: number, onProgress: (bytes: number, convert: boolean) => void, wanted: () => boolean): Promise<Buffered> {
  let have = 0;
  let failed = false;
  let wake: (() => void) | null = null;
  let convert = false;
  const sub = Pg.addListener('onProgress', (e) => {
    if (e.id !== 'tv') return;
    if (e.bytes < 0) failed = true;
    else {
      have = Math.max(have, e.bytes);
      onProgress(have, convert);
    }
    wake?.();
  });
  try {
    const r = await start();
    if (!r.buffered) return r;
    convert = !!r.convert;
    onProgress(have, convert);
    have = Math.max(have, r.have ?? 0);
    for (;;) {
      if (failed) throw Object.assign(new Error(r.convert ? t.err.tvConvert : t.err.tvCopy), { code: 'TV_COPY' });
      if (!wanted()) throw Object.assign(new Error(t.stopped), { code: 'CANCELLED' });
      if (have >= size) return r;
      await new Promise<void>((resolve) => {
        wake = resolve;
        setTimeout(resolve, 500);
      });
      wake = null;
    }
  } finally {
    sub.remove();
  }
}

/**
 * Une vidéo du PC pour la télé : copiée en arrière-plan (lue au fil de l'eau sur le PC, elle
 * saccadait), et convertie si la télé l'afficherait mal (tournée par un drapeau, HEVC).
 */
export async function bufferVideoForTv(pc: PcSettings, password: string, f: PcFile, onProgress: (bytes: number, convert: boolean) => void, wanted: () => boolean = () => true, convert = true): Promise<Buffered> {
  const buffer = Pg.tvBufferVideo;
  if (!buffer) return { ...(await prepareForTv(pc, password, f)), buffered: false };
  return waitForTv(
    async () => {
      try {
        return await buffer(f.path, f.size, convert);
      } catch (e) {
        if (errorCode(e) !== 'NOT_CONNECTED' && errorCode(e) !== 'CONNECTION') throw e;
        await connect(pc, password);
        // Passé à une autre vidéo pendant la reconnexion : ne pas relancer celle-ci, elle arrêterait l'autre.
        if (!wanted()) throw Object.assign(new Error(t.stopped), { code: 'CANCELLED' });
        return buffer(f.path, f.size, convert);
      }
    },
    f.size,
    onProgress,
    wanted,
  );
}

/** Une vidéo du téléphone pour la télé : convertie si la télé l'afficherait mal, sinon telle quelle. */
export function bufferPhoneVideoForTv(uri: string, size: number, onProgress: (bytes: number, convert: boolean) => void, wanted: () => boolean, convert = true): Promise<Buffered> {
  const buffer = Pg.tvBufferLocal;
  if (!buffer) throw Object.assign(new Error(t.err.unsupported), { code: 'UNSUPPORTED' });
  return waitForTv(() => buffer(uri, size, convert), size, onProgress, wanted);
}

/** L'image d'une vidéo du PC (lue sur le PC, gardée en cache), ou null. */
export async function pcVideoThumbnail(f: PcFile): Promise<string | null> {
  const thumb = Pg.pcVideoThumb;
  if (!thumb) return null;
  return again(() => thumb(f.path, f.size, 384));
}

let lastGroups: FolderGroup[] = [];
/** Les groupes lus en dernier, pour ouvrir un mois depuis son écran. */
export const rememberGroups = (g: FolderGroup[]) => {
  lastGroups = g;
};
export const rememberedGroup = (i: number): FolderGroup | null => lastGroups[i] ?? null;

/** Le nom d'un groupe : « nov. 2026 », ou le dossier (« 2026 », « Vacances »). */
export const groupName = (g: FolderGroup) => (g.key ? shortMonth(g.key) : g.label || t.tools.photosRoot);
