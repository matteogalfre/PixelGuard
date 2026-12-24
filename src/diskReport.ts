// Le bilan de la synchro du disque dur externe, tel que la tâche du PC l'écrit, et la demande que
// le téléphone lui dépose. Sans dépendance.

/** Un disque externe branché sur le PC (USB, carte SD). */
export type ExternalDrive = { letter: string; label: string; size: number; free: number; folders: string[] };

/** Ce que la tâche a fait de la dernière demande du téléphone. */
export type RequestOutcome = '' | 'set' | 'stopped' | 'paused' | 'resumed' | 'diskonly' | 'no-drive' | 'bad-folder' | 'invalid';

/** Où va la sauvegarde : PC et disque dur, PC seulement, ou disque dur seulement (le PC sert d'attente). */
export type DiskMode = 'both' | 'pc' | 'disk';

/** Le bilan que la tâche « PixelGuard disque dur » laisse sur le PC (voir PixelGuard-PC.cmd). */
export type DiskReport = {
  /** La surveillance tourne (version 2 du script) : le disque se règle depuis le téléphone. */
  watcher: boolean;
  /** Dernier passage de la tâche (toutes les 2 minutes quand le PC est allumé). */
  checkedAt: string;
  /** Un disque est choisi. */
  configured: boolean;
  label: string;
  path: string;
  present: boolean;
  lastSeen: string;
  lastSync: string;
  /** Copie en cours : `verified` fichiers copiés (phase « copy ») puis relus (« verify ») sur `todo`. */
  syncing: boolean;
  /** « PC seulement » : plus rien n'est copié sur le disque (null : tâche trop ancienne pour le savoir). */
  paused: boolean | null;
  /** Où va la sauvegarde (null : tâche d'avant la 0.9.5, qui ne connaît que la pause). */
  mode: DiskMode | null;
  phase: '' | 'copy' | 'verify';
  todo: number;
  verified: number;
  copied: number;
  failed: string[];
  damaged: string[];
  missing: number;
  missingSample: string[];
  pcFolders: Record<string, number>;
  diskFolders: Record<string, number>;
  drives: ExternalDrive[];
  /** Place libre et taille du disque du PC et du disque dur, en octets (-1 : inconnu). */
  pcFree: number;
  pcSize: number;
  diskFree: number;
  diskSize: number;
  /** Octets à copier sur le disque (copie en cours) et restés absents après la dernière copie. */
  todoBytes: number;
  missingBytes: number;
  /** Vérification mensuelle du disque : dernière complète, en cours, avancement, différences. */
  verifyAt: string;
  verifyRunning: boolean;
  verifyDone: number;
  verifyTotal: number;
  verifyBad: string[];
  error: string;
  errorAt: string;
  request: RequestOutcome;
  requestAt: string;
};

export const DISK_REPORT = '.pixelguard-disque.json';
export const DISK_REQUEST = '.pixelguard-disque-demande.json';
/** Les fichiers du PC qui sont aussi sur le disque, un chemin par ligne (écrit par la tâche). */
export const DISK_LIST = '.pixelguard-disque-liste.txt';

const OUTCOMES: RequestOutcome[] = ['set', 'stopped', 'paused', 'resumed', 'diskonly', 'no-drive', 'bad-folder', 'invalid'];

export function parseDiskReport(text: string): DiskReport | null {
  try {
    const j = JSON.parse(text);
    if (!j || typeof j !== 'object' || (j.version !== 1 && j.version !== 2)) return null;
    const arr = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
    const num = (v: unknown) => (typeof v === 'number' && v >= 0 ? v : -1);
    const map = (v: unknown) =>
      v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, n]) => [k, Number(n) || 0])) : {};
    const drives: ExternalDrive[] = Array.isArray(j.drives)
      ? j.drives
          .filter((d: unknown) => d && typeof d === 'object')
          .map((d: Record<string, unknown>) => ({
            letter: String(d.letter ?? ''),
            label: String(d.label ?? ''),
            size: Number(d.size) || 0,
            free: Number(d.free) || 0,
            folders: arr(d.folders),
          }))
          .filter((d: ExternalDrive) => /^[A-Z]$/i.test(d.letter))
      : [];
    const request = String(j.request ?? '') as RequestOutcome;
    return {
      watcher: j.version === 2 && !!j.watcher,
      checkedAt: String(j.checkedAt ?? ''),
      // Version 1 : un bilan n'existait que si un disque était choisi.
      configured: j.version === 1 ? true : !!j.configured,
      label: String(j.label ?? ''),
      path: String(j.path ?? ''),
      present: !!j.present,
      paused: typeof j.paused === 'boolean' ? j.paused : null,
      mode: j.mode === 'both' || j.mode === 'pc' || j.mode === 'disk' ? j.mode : null,
      lastSeen: String(j.lastSeen ?? ''),
      lastSync: String(j.lastSync ?? ''),
      syncing: !!j.syncing,
      phase: j.phase === 'copy' || j.phase === 'verify' ? j.phase : '',
      todo: Number(j.todo) || 0,
      verified: Number(j.verified) || 0,
      copied: Number(j.copied) || 0,
      failed: arr(j.failed),
      damaged: arr(j.damaged),
      missing: Number(j.missing) || 0,
      missingSample: arr(j.missingSample),
      pcFolders: map(j.pcFolders),
      diskFolders: map(j.diskFolders),
      drives,
      pcFree: num(j.pcFree),
      pcSize: num(j.pcSize),
      diskFree: num(j.diskFree),
      diskSize: num(j.diskSize),
      todoBytes: Number(j.todoBytes) || 0,
      missingBytes: Number(j.missingBytes) || 0,
      verifyAt: String(j.verifyAt ?? ''),
      verifyRunning: !!j.verifyRunning,
      verifyDone: Number(j.verifyDone) || 0,
      verifyTotal: Number(j.verifyTotal) || 0,
      verifyBad: arr(j.verifyBad),
      error: String(j.error ?? ''),
      errorAt: String(j.errorAt ?? ''),
      request: OUTCOMES.includes(request) ? request : '',
      requestAt: String(j.requestAt ?? ''),
    };
  } catch {
    return null;
  }
}

/** Le sous-dossier choisi sur le disque : relatif, sans « .. » ni caractère interdit (le PC revérifie). */
export function cleanDiskFolder(input: string): string | null {
  const f = input.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!f || f.length > 200 || /[:*?"<>|]/.test(f) || f.split('/').some((p) => p === '..' || p === '.' || !p.trim())) return null;
  return f;
}

/** La demande que le téléphone dépose pour la tâche du PC. */
export function diskRequest(
  r: { action: 'stop' } | { action: 'pause' } | { action: 'resume' } | { action: 'mode'; mode: DiskMode } | { action: 'set'; letter: string; label: string; folder: string },
): string {
  return JSON.stringify({ ...r, at: new Date().toISOString() });
}

/** Les empreintes calculées par le PC (tâche PixelGuard) : « md5 <tab> taille <tab> chemin » par ligne. */
export const HASH_LIST = '.pixelguard-empreintes.txt';

/**
 * Les fichiers qui ne sont plus que sur le disque dur (« disque dur seulement ») : même format que
 * les empreintes. Chaque copie y a été relue et comparée (MD5) avant d'être retirée du PC.
 */
export const SOLO_LIST = '.pixelguard-disque-seul.txt';

export type PcHash = { md5: string; size: number };

/**
 * La liste des empreintes du PC, par chemin en minuscules. Une ligne mal formée est ignorée : le
 * fichier sera alors relu par le Wi-Fi, comme sans liste.
 */
export function parseHashList(text: string): Map<string, PcHash> {
  const out = new Map<string, PcHash>();
  for (const raw of text.split(/\r?\n/)) {
    const parts = raw.replace(/^\uFEFF/, '').split('\t');
    if (parts.length !== 3) continue;
    const [md5, size, path] = parts;
    const n = Number(size);
    if (!/^[0-9a-f]{32}$/i.test(md5) || !Number.isSafeInteger(n) || n < 0 || !path.trim()) continue;
    out.set(path.trim().replace(/\\/g, '/').toLowerCase(), { md5: md5.toLowerCase(), size: n });
  }
  return out;
}

/** Les chemins de la liste « aussi sur le disque », en minuscules (Windows ne les distingue pas). */
export function parseDiskList(text: string): Set<string> {
  return new Set(
    text
      .split(/\r?\n/)
      .map((l) => l.replace(/^\uFEFF/, '').trim().replace(/\\/g, '/').toLowerCase())
      .filter(Boolean),
  );
}

/**
 * Pas assez de place : ce qu'il faut envoyer (avec 1 Go de marge) dépasse la place libre, ou il
 * reste moins de 5 % du disque. null si tout va bien ou si on ne sait pas.
 */
export function spaceProblem(need: number, free: number, total: number): 'full' | 'low' | null {
  if (!(free >= 0)) return null;
  if (need > 0 && need + 1024 ** 3 > free) return 'full';
  if (total > 0 && free < total * 0.05) return 'low';
  return null;
}

/** La tâche ne passe plus (PC éteint, tâche arrêtée) : son dernier passage date de plus de 10 min (elle passe chaque minute). */
export function watcherStale(report: DiskReport, now = Date.now()): boolean {
  const at = Date.parse(report.checkedAt);
  return !at || now - at > 10 * 60_000;
}
