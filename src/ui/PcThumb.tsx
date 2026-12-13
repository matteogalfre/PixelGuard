import { useEffect, useState } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';

import { isVideo, pcThumbnail, pcVideoThumbnail, type PcFile, type PcThumbnail } from '../pcTools';
import { Icon, Thumb } from './kit';

// Les vignettes se lisent sur le PC (64 Ko chacune) : 4 à la fois au plus, et seulement pour les
// cases encore à l'écran quand vient leur tour (un mois de 500 photos ne lance pas 500 lectures).
let active = 0;
const waiting: (() => void)[] = [];

async function limited<T>(fn: () => Promise<T>, wanted: () => boolean): Promise<T | null> {
  if (active >= 4) await new Promise<void>((r) => waiting.push(r));
  if (!wanted()) {
    waiting.shift()?.();
    return null;
  }
  active++;
  try {
    return await fn();
  } finally {
    active--;
    waiting.shift()?.();
  }
}

/** La vignette d'un fichier du PC (rangée dans son EXIF), ou `uri` si on a déjà mieux. */
export function PcThumb({ file, size, uri, radius = 10, style }: { file: PcFile; size: number | `${number}%`; uri?: string | null; radius?: number; style?: StyleProp<ViewStyle> }) {
  const [thumb, setThumb] = useState<PcThumbnail | null>(null);
  useEffect(() => {
    if (uri) return;
    let alive = true;
    // Une vidéo : une image tirée de la vidéo, lue sur le PC (le téléphone la garde ensuite).
    const load = isVideo(file.name)
      ? () => pcVideoThumbnail(file).then((u) => (u ? { uri: u, rotate: 0 } : null))
      : () => pcThumbnail(file.path);
    limited(load, () => alive)
      .then((u) => alive && u && setThumb(u))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [file.path, file.name, file.size, uri]);
  return (
    <View>
      {/* `uri` (déjà préparée) est droite ; la vignette EXIF demande parfois un quart de tour. */}
      <Thumb uri={uri ?? thumb?.uri} rotate={uri ? 0 : thumb?.rotate} size={size} radius={radius} style={style} />
      {isVideo(file.name) ? (
        <View style={{ position: 'absolute', left: 6, bottom: 6 }}>
          <Icon name="play-circle" size={20} color="#FFFFFF" />
        </View>
      ) : null}
    </View>
  );
}
