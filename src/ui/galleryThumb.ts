// La vignette d'une vidéo du téléphone. Tirer une image de la vidéo entière, pour chaque case de
// la grille, faisait attendre plusieurs secondes : Android garde déjà une vignette de chaque média
// (MediaStore), on la demande au natif. Ailleurs (iPhone, navigateur), l'uri de la galerie suffit.
import { useEffect, useState } from 'react';

import { Pg } from '../native';

const done = new Map<string, string | null>();
const pending = new Map<string, Promise<string | null>>();

// Quelques demandes à la fois : une grille de 60 vidéos ne lance pas 60 lectures d'un coup.
let active = 0;
const waiting: (() => void)[] = [];

async function limited<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= 6) await new Promise<void>((r) => waiting.push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    waiting.shift()?.();
  }
}

/** Taille demandée : assez pour une case de grille et pour l'aperçu de la télécommande. */
const PX = 384;

function load(uri: string): Promise<string | null> {
  const thumb = Pg.mediaThumb;
  if (!thumb) return Promise.resolve(uri);
  let p = pending.get(uri);
  if (!p) {
    p = limited(() => thumb(uri, PX))
      .catch(() => null)
      .then((u) => {
        done.set(uri, u);
        pending.delete(uri);
        return u;
      });
    pending.set(uri, p);
  }
  return p;
}

/**
 * L'image à montrer pour un média de la galerie : la photo elle-même, ou pour une vidéo sa
 * vignette Android (undefined le temps de la lire, l'uri d'origine si Android n'en a pas).
 */
export function useGalleryThumb(uri: string | undefined, video: boolean): string | undefined {
  const known = uri && video ? done.get(uri) : undefined;
  const [thumb, setThumb] = useState<string | null | undefined>(known);
  const native = !!Pg.mediaThumb;
  useEffect(() => {
    if (!uri || !video || !native) return;
    if (done.has(uri)) {
      setThumb(done.get(uri));
      return;
    }
    let alive = true;
    setThumb(undefined);
    load(uri).then((u) => alive && setThumb(u));
    return () => {
      alive = false;
    };
  }, [uri, video, native]);
  if (!uri || !video || !native) return uri;
  if (thumb === undefined) return undefined;
  return thumb ?? uri;
}
