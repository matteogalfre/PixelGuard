export type Album = { id: string; name: string; path: string; count: number; bytes: number; cover: string };

export type MediaItem = {
  id: string;
  name: string;
  size: number;
  /** Date de prise de vue en ms, 0 si inconnue. */
  taken: number;
  /** Date de modification en ms. */
  modified: number;
  video: boolean;
  bucketId: string;
  bucketName: string;
  relativePath: string;
  uri: string;
};

/**
 * `encrypt` : à l'appairage (login), chiffré si le PC le permet ; ensuite (connect), chiffré ou
 * erreur NOT_ENCRYPTED, jamais de repli silencieux.
 * `identity` : nom NetBIOS du PC appairé. À la connexion (pas à l'appairage), un PC qui annonce
 * un autre nom dans son défi NTLM ne reçoit ni l'utilisateur ni la réponse au mot de passe
 * (erreur PC_CHANGED). "" : pas encore connu.
 */
export type SmbSettings = { host: string; share: string; user: string; password: string; encrypt: boolean; identity: string };
/**
 * `shares` vaut null si le PC refuse de lister ses dossiers partagés.
 * `encrypted` : contenu chiffré en SMB 3 (sinon seulement signé, lisible sur le réseau).
 * `identity` : le nom NetBIOS que le PC a annoncé, null s'il n'en annonce pas.
 */
export type LoginInfo = { dialect: string; signed: boolean; encrypted: boolean; shares: string[] | null; identity: string | null };
export type FoundPc = { ip: string; name: string };
export type RemoteEntry = { name: string; size: number; dir: boolean };
export type VerifyResult = { same: boolean; local: string; remote: string | null; missing: boolean };
export type SpeedResult = {
  bytes: number;
  seconds: number;
  dialect: string;
  signed: boolean;
  encrypted: boolean;
  /** « système » (AES matériel) ou « Java » (BouncyCastle). */
  signingCrypto: string;
  maxWrite: number;
};

/** Une télé (lecteur DLNA) qui a répondu sur le Wi-Fi : l'adresse de sa description. */
export type TvAnswer = { location: string; address: string };
/** Un fichier du PC prêt pour la télé : `uri` est la photo préparée (null pour une vidéo). */
export type TvMedia = { token: string; uri: string | null; mime: string; size: number; width: number; height: number };

/** Une page du petit serveur : chemin (« / »), type, contenu, nom de fichier si à télécharger. */
export type ServedPage = { path: string; type: string; body: string; download: string };

export type PgApi = {
  listAlbums(): Promise<Album[]>;
  listMedia(bucketIds: string[]): Promise<MediaItem[]>;
  /** Change quand la galerie ou l'accès aux photos change ; "" si on ne sait pas (relire). */
  galleryVersion(): Promise<string>;
  discover(): Promise<FoundPc[]>;
  probe(host: string): Promise<boolean>;
  login(settings: SmbSettings): Promise<LoginInfo>;
  connect(settings: SmbSettings): Promise<LoginInfo>;
  disconnect(): Promise<boolean>;
  list(dir: string): Promise<RemoteEntry[]>;
  mkdirs(dir: string): Promise<boolean>;
  /** Taille lue sur chaque fichier (pas dans la liste du dossier), -1 s'il n'existe pas. */
  statFiles(paths: string[]): Promise<number[]>;
  testWrite(dir: string): Promise<{ ok: boolean }>;
  speedTest(dir: string, megabytes: number): Promise<SpeedResult>;
  /**
   * `sourceKey` identifie l'original : seul un « .part » écrit par lui peut être repris.
   * `md5` : empreinte de tout l'original tel qu'il a été lu et envoyé (reprise comprise).
   */
  upload(uri: string, remotePath: string, size: number, transferId: string, sourceKey: string): Promise<{ bytes: number; md5: string }>;
  /**
   * `expectedMd5` vide : relit l'original et la copie. Sinon (empreinte prise à l'envoi, original
   * inchangé depuis), ne relit que la copie du PC.
   */
  verify(uri: string, remotePath: string, size: number, expectedMd5: string): Promise<VerifyResult>;
  /**
   * Au plus `length` octets (1 Mo au plus) à partir de `offset`, en base64 : de quoi lire l'EXIF
   * sans tout télécharger. null si le fichier n'existe pas, "" au-delà de la fin.
   */
  readRemote(path: string, offset: number, length: number): Promise<string | null>;
  /** MD5 de la copie du PC : null si absente, « taille:N » si elle n'a pas `size` octets. */
  remoteMd5(path: string, size: number): Promise<string | null>;
  /** Déplace un fichier dans le partage (dossiers créés au besoin), sans écraser : EXISTS sinon. */
  move(from: string, to: string): Promise<boolean>;
  /**
   * Ramène un fichier du PC dans la galerie du téléphone (Android : Images ou Films/PixelGuard ;
   * iPhone : Photos). Progression par onProgress avec `transferId`. Renvoie l'uri du nouveau média.
   */
  download(remotePath: string, size: number, name: string, video: boolean, transferId: string): Promise<{ uri: string }>;
  /**
   * Un fichier du PC à montrer en grand : copié dans le cache de l'appli (un seul à la fois).
   * Vidéo : une image tirée vers 1 s. TOO_BIG au-delà de 300 Mo.
   */
  previewFile(path: string, size: number, video: boolean): Promise<{ uri: string }>;
  /** Place libre et taille du disque du PC qui porte le partage connecté, en octets. */
  shareSpace(): Promise<{ free: number; total: number }>;
  /** Écrit ou remplace un petit fichier (1 Mo au plus, en base64) sur le partage. */
  writeRemote(path: string, base64: string): Promise<boolean>;
  cancel(): void;
  resetCancel(): void;
  holdWifi(on: boolean): void;
  /**
   * Service de premier plan : la sauvegarde continue écran éteint, avec une notification. Chaque
   * opération le tient sous son titre (plusieurs à la fois possible) ; il s'arrête avec la dernière.
   */
  startTransferService(title: string, text: string, stopLabel: string): void;
  /** `title` : celui passé à startTransferService. */
  updateTransferService(text: string, progress: number, max: number, title: string): void;
  /** `finalText` vide : la notification disparaît ; sinon elle reste avec ce texte. */
  stopTransferService(title: string, finalText: string): void;
  /** Renvoie les uri vraiment supprimées (Android : toutes ou aucune ; iPhone : photos complètes). */
  removeFromPhone(uris: string[], toTrash: boolean): Promise<string[]>;
  /** Android seulement : lit un QR avec ZXing, renvoie son texte (null si annulé). Sur iPhone, expo-camera. */
  scanQr?(prompt: string): Promise<string | null>;
  /**
   * Un petit serveur web le temps de préparer un PC : le téléphone donne lui-même « Prepare my PC »
   * au navigateur du PC (sur le port 8800 s'il est libre). `ip` : son adresse sur le Wi-Fi.
   */
  startPrepServer?(pages: ServedPage[]): Promise<{ ip: string | null; port: number }>;
  stopPrepServer?(): Promise<boolean>;
  /** Android seulement : cherche les télés (DLNA) sur le Wi-Fi. */
  tvSearch?(timeoutMs: number): Promise<TvAnswer[]>;
  /**
   * Android seulement : une requête HTTP vers la télé (réseau local seulement, par le Wi-Fi).
   * Faite par le natif : l'appli n'a pas le droit au HTTP en clair.
   */
  tvHttp?(url: string, method: 'GET' | 'POST', headers: Record<string, string>, body: string, timeoutMs: number): Promise<{ status: number; body: string }>;
  /** Android seulement : le serveur qui passe les fichiers à la télé, ouvert à la seule adresse `tvIp`. */
  tvStart?(tvIp: string): Promise<{ ip: string; port: number }>;
  /**
   * Android seulement : une photo est lue sur le PC et réduite à la taille d'un écran 4K (JPEG) ;
   * une vidéo est lue sur le PC au fil de la lecture. Servi à l'adresse /m/<token>.
   */
  tvPrepare?(path: string, size: number, video: boolean): Promise<TvMedia>;
  /**
   * Android seulement : lance la copie d'une vidéo du PC sur le téléphone, en arrière-plan
   * (progression : événement onProgress, id « tv », -1 si elle échoue), et rend la main tout de
   * suite. La télé est servie depuis la copie, et depuis le PC pour ce qui n'est pas encore arrivé.
   * `have` : octets déjà copiés (une copie reprise). `buffered` à false : pas la place, lue sur le
   * PC au fil de l'eau. Une nouvelle vidéo, ou tvCancel, arrête la copie.
   */
  tvBufferVideo?(path: string, size: number, convert: boolean): Promise<TvMedia & { buffered: boolean; convert?: boolean; have?: number }>;
  tvCancel?(): void;
  /**
   * Android seulement : une vidéo du téléphone pour la télé. Tournée par un drapeau ou en HEVC, elle
   * est convertie en arrière-plan (`convert`, progression « tv » comme tvBufferVideo) ; sinon servie
   * telle quelle (`buffered` à false).
   */
  tvBufferLocal?(uri: string, size: number, convert: boolean): Promise<TvMedia & { buffered: boolean; convert?: boolean; have?: number }>;
  /** Android seulement : l'image d'une vidéo du PC (fichier JPEG local, vers `px` pixels), ou null. */
  pcVideoThumb?(path: string, size: number, px: number): Promise<string | null>;
  /** Android seulement : pareil pour une photo ou une vidéo du téléphone (son uri de la galerie). */
  tvPrepareLocal?(uri: string, size: number, video: boolean): Promise<TvMedia>;
  tvStop?(): Promise<boolean>;
  /**
   * Android seulement : la vignette qu'Android garde pour un média de la galerie (uri content://),
   * en fichier JPEG local d'environ `px` pixels, ou null.
   */
  mediaThumb?(uri: string, px: number): Promise<string | null>;
  saveText(name: string, text: string): Promise<boolean>;
  loadText(name: string): Promise<string | null>;
  addListener(event: 'onProgress', cb: (e: { id: string; bytes: number }) => void): { remove(): void };
  /**
   * `reason` : « user » (notification), « timeout » (6 h par jour d'Android 15), « background » (iPhone).
   * `owner` : le titre de l'opération à arrêter (celle que montrait la notification) ; absent, toutes.
   */
  addListener(event: 'onStopRequested', cb: (e: { reason?: string; owner?: string | null }) => void): { remove(): void };
};
