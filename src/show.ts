// Ce qu'on montre en grand ou sur la télé : une photo (ou vidéo) du PC, ou du téléphone.
import { bufferPhoneVideoForTv, bufferVideoForTv, isVideo, prepareForTv, previewPcFile, type PcFile } from './pcTools';
import { Pg, type MediaItem } from './native';
import type { PcSettings } from './store';

export type ShowItem = {
  id: string;
  name: string;
  size: number;
  video: boolean;
  /** Fichier du PC. */
  pc?: PcFile;
  /** Uri de la galerie du téléphone (content://media/…). */
  phone?: string;
};

export const fromPc = (f: PcFile): ShowItem => ({ id: f.path, name: f.name, size: f.size, video: isVideo(f.name), pc: f });
export const fromPhone = (m: MediaItem): ShowItem => ({ id: m.id, name: m.name, size: m.size, video: m.video, phone: m.uri });

/** `uri` : l'image à montrer sur le téléphone ; `token` : l'adresse pour la télé (null sans télé possible). */
export type Prepared = { uri: string | null; token: string | null; mime: string; size: number };

/**
 * Prépare un élément pour la télé (Android) : photo réduite en JPEG, vidéo servie au fil de l'eau.
 * Sans télé possible (iPhone), un fichier du PC est seulement copié pour être vu en grand.
 */
export async function prepareItem(pc: PcSettings, password: string, it: ShowItem): Promise<Prepared> {
  if (it.phone) {
    const prep = Pg.tvPrepareLocal;
    if (!prep) return { uri: it.video ? null : it.phone, token: null, mime: '', size: it.size };
    const r = await prep(it.phone, it.size, it.video);
    return { uri: r.uri, token: r.token, mime: r.mime, size: r.size };
  }
  const f = it.pc as PcFile;
  if (Pg.tvPrepare) {
    const r = await prepareForTv(pc, password, f);
    return { uri: r.uri, token: r.token, mime: r.mime, size: r.size };
  }
  return { uri: await previewPcFile(pc, password, f), token: null, mime: '', size: f.size };
}

/** Une vidéo du PC copiée sur le téléphone avant d'aller sur la télé ; `onProgress` de 0 à 1. */
/**
 * Une vidéo (du PC ou du téléphone) prête pour la télé : copiée et, si la télé l'afficherait mal
 * (tournée, HEVC), convertie. `onProgress` : de 0 à 1, et si c'est une conversion.
 */
/** `convert` à false : jamais convertie (on a choisi de ne pas attendre la conversion). */
export async function bufferForTv(pc: PcSettings, password: string, it: ShowItem, onProgress: (ratio: number, convert: boolean) => void, wanted: () => boolean, convert = true): Promise<Prepared> {
  const ratio = (bytes: number, convert: boolean) => onProgress(it.size ? Math.min(1, bytes / it.size) : 0, convert);
  const r = it.phone
    ? await bufferPhoneVideoForTv(it.phone, it.size, ratio, wanted, convert)
    : await bufferVideoForTv(pc, password, it.pc as PcFile, ratio, wanted, convert);
  // Convertie : sa taille finale n'est pas celle de l'original ; la télé la lira dans la réponse.
  return { uri: r.uri, token: r.token, mime: r.mime, size: r.convert ? 0 : r.size };
}
