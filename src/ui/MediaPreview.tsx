import { Image } from 'expo-image';
import { useVideoPlayer, VideoView } from 'expo-video';
import { Modal, Pressable, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { lang, t } from '../i18n';
import { humanBytes } from '../logic';
import { Icon, t as ty } from './kit';

export type PreviewMedia = { uri: string; name: string; size: number; video: boolean };

/**
 * Une photo ou une vidéo du téléphone en grand, par-dessus l'écran (appui long sur une vignette).
 * La vidéo se lit ici même. Sur iPhone, l'adresse de la galerie (ph://) ne se lit pas comme une
 * vidéo : on montre alors son image.
 */
export function MediaPreview({ media, onClose }: { media: PreviewMedia | null; onClose: () => void }) {
  const insets = useSafeAreaInsets();
  return (
    <Modal visible={!!media} animationType="fade" onRequestClose={onClose} transparent statusBarTranslucent>
      <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.94)', paddingTop: insets.top + 8, paddingBottom: insets.bottom + 12 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, gap: 12 }}>
          <View style={{ flex: 1 }}>
            <Text style={[ty.h3, { color: '#FFFFFF' }]} numberOfLines={1}>{media?.name}</Text>
            <Text style={[ty.small, { color: '#C9CED6' }]} numberOfLines={1}>{media ? humanBytes(media.size, lang) : ''}</Text>
          </View>
          <Pressable onPress={onClose} accessibilityRole="button" accessibilityLabel={t.close} hitSlop={14}>
            <Icon name="close" size={28} color="#FFFFFF" />
          </Pressable>
        </View>
        <View style={{ flex: 1, padding: 12 }}>
          {media && media.video && !media.uri.startsWith('ph://') ? (
            <Player uri={media.uri} />
          ) : media ? (
            <Image source={{ uri: media.uri }} style={{ width: '100%', height: '100%' }} contentFit="contain" transition={120} />
          ) : null}
        </View>
      </View>
    </Modal>
  );
}

/** Lecteur monté seulement le temps de l'aperçu : la vidéo s'arrête quand on ferme. */
function Player({ uri }: { uri: string }) {
  const player = useVideoPlayer(uri, (p) => {
    p.loop = false;
    p.play();
  });
  return <VideoView player={player} style={{ width: '100%', height: '100%' }} contentFit="contain" nativeControls />;
}
