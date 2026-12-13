import { Image } from 'expo-image';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { lang, t } from '../i18n';
import { humanBytes } from '../logic';
import { errorMessage } from '../native';
import { isVideo, previewPcFile, type PcFile } from '../pcTools';
import { useApp } from '../state';
import { C, Icon, t as ty } from './kit';

/** Un fichier du PC en grand, par-dessus l'écran. Une vidéo montre une image tirée de la vidéo. */
export function PcPreview({ file, onClose }: { file: PcFile | null; onClose: () => void }) {
  const app = useApp();
  const insets = useSafeAreaInsets();
  const [uri, setUri] = useState<string | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!file) return;
    let alive = true;
    setUri(null);
    setError('');
    previewPcFile(app.pc, app.password, file)
      .then((u) => alive && setUri(u))
      .catch((e) => alive && setError(errorMessage(e)));
    return () => {
      alive = false;
    };
  }, [file, app.pc, app.password]);

  return (
    <Modal visible={!!file} animationType="fade" onRequestClose={onClose} transparent statusBarTranslucent>
      <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.94)', paddingTop: insets.top + 8, paddingBottom: insets.bottom + 12 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, gap: 12 }}>
          <View style={{ flex: 1 }}>
            <Text style={[ty.h3, { color: '#FFFFFF' }]} numberOfLines={1}>{file?.name}</Text>
            <Text style={[ty.small, { color: '#C9CED6' }]} numberOfLines={2}>
              {file ? `${humanBytes(file.size, lang)} · ${file.path}` : ''}
            </Text>
          </View>
          <Pressable onPress={onClose} accessibilityRole="button" accessibilityLabel={t.close} hitSlop={14}>
            <Icon name="close" size={28} color="#FFFFFF" />
          </Pressable>
        </View>
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 12 }}>
          {uri ? (
            <Image source={{ uri }} style={{ width: '100%', height: '100%' }} contentFit="contain" />
          ) : error ? (
            <Text style={[ty.body, { color: C.warn, textAlign: 'center' }]}>{error}</Text>
          ) : (
            <ActivityIndicator size="large" color="#FFFFFF" />
          )}
        </View>
        {file && isVideo(file.name) && uri ? (
          <Text style={[ty.small, { color: '#C9CED6', textAlign: 'center' }]}>{t.tools.dupsVideoFrame}</Text>
        ) : null}
      </View>
    </Modal>
  );
}
