import { Pg, type Album, type MediaItem } from './native';

// La galerie n'est relue que si elle a changé : sur une grosse photothèque, la relire à chaque
// retour sur l'accueil prend du temps et de la batterie.
let version = '';
let albums: Album[] | null = null;
const media = new Map<string, MediaItem[]>();
let epoch = 0;

/** Change chaque fois que la copie de la galerie est oubliée : de quoi savoir qu'elle a bougé. */
export const galleryEpoch = () => epoch;

async function check(): Promise<void> {
  const v = await Pg.galleryVersion().catch(() => '');
  // "" : version inconnue, on ne garde rien.
  if (!v || v !== version) forgetGallery();
  version = v;
}

/** À l'oubli : retour dans l'appli, accès aux photos redemandé. */
export function forgetGallery(): void {
  epoch++;
  version = '';
  albums = null;
  media.clear();
  reading.clear();
}

export async function galleryAlbums(): Promise<Album[]> {
  await check();
  if (!albums) albums = await Pg.listAlbums();
  return albums;
}

// Lectures en cours, par sélection : deux demandes en même temps (au démarrage, l'accueil et les
// chiffres) attendent la même lecture au lieu de relire deux fois toute la galerie.
const reading = new Map<string, Promise<MediaItem[]>>();

export async function galleryMedia(albumIds: string[]): Promise<MediaItem[]> {
  await check();
  const key = [...albumIds].sort().join('|');
  const list = media.get(key);
  if (list) return list;
  let p = reading.get(key);
  if (!p) {
    const at = epoch;
    p = Pg.listMedia(albumIds)
      .then((l) => {
        // Galerie oubliée pendant la lecture : on ne garde pas une liste peut-être périmée.
        if (at === epoch) {
          if (media.size >= 4) media.clear();
          media.set(key, l);
        }
        return l;
      })
      .finally(() => reading.delete(key));
    reading.set(key, p);
  }
  return p;
}
