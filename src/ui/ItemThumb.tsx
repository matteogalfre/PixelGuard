import { View, type StyleProp, type ViewStyle } from 'react-native';

import type { ShowItem } from '../show';
import { Icon, Thumb } from './kit';
import { useGalleryThumb } from './galleryThumb';
import { PcThumb } from './PcThumb';

/** La vignette d'une photo du PC (lue dans son EXIF) ou du téléphone (la galerie). */
export function ItemThumb({ item, size, uri, radius = 10, style }: { item: ShowItem; size: number | `${number}%`; uri?: string | null; radius?: number; style?: StyleProp<ViewStyle> }) {
  if (item.pc) return <PcThumb file={item.pc} size={size} uri={uri} radius={radius} style={style} />;
  return <PhoneThumb uri={uri ?? item.phone} video={item.video} size={size} radius={radius} style={style} />;
}

/** Une photo ou une vidéo du téléphone ; une vidéo montre la vignette qu'Android en garde. */
export function PhoneThumb({ uri, video, size, radius = 10, style }: { uri?: string; video: boolean; size: number | `${number}%`; radius?: number; style?: StyleProp<ViewStyle> }) {
  const look = useGalleryThumb(uri, video);
  return (
    <View>
      <Thumb uri={look} size={size} radius={radius} style={style} />
      {video ? (
        <View style={{ position: 'absolute', left: 6, bottom: 6 }}>
          <Icon name="play-circle" size={20} color="#FFFFFF" />
        </View>
      ) : null}
    </View>
  );
}
