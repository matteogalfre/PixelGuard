import { useLocalSearchParams } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { FlatList, Pressable, Text, useWindowDimensions, View } from 'react-native';

import { t } from '../i18n';
import { errorMessage } from '../native';
import { groupFiles, groupName, rememberedGroup, type PcFile } from '../pcTools';
import { useApp } from '../state';
import { tvAvailable } from '../tv';
import { C, Header, MainButton, Screen, t as ty } from '../ui/kit';
import { PcThumb } from '../ui/PcThumb';
import { fromPc } from '../show';
import { TvRemote } from '../ui/TvRemote';

const GAP = 8;

/** Les photos d'un mois du PC, en grille ; en grand sur le téléphone ou sur la télé. */
export default function PhotosMonth() {
  const app = useApp();
  const { i } = useLocalSearchParams<{ i: string }>();
  const group = rememberedGroup(Number(i));
  const { width } = useWindowDimensions();
  const [files, setFiles] = useState<PcFile[] | null>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<{ index: number; tv: boolean } | null>(null);

  useEffect(() => {
    if (!group) return;
    let alive = true;
    groupFiles(app.pc, app.password, group)
      .then((f) => alive && setFiles(f))
      .catch((e) => alive && setError(errorMessage(e)));
    return () => {
      alive = false;
    };
  }, [group, app.pc, app.password]);

  const items = useMemo(() => (files ?? []).map(fromPc), [files]);
  const cell = Math.floor((width - 40 - GAP * 2) / 3);

  return (
    <Screen scroll={false}>
      <FlatList
        data={files ?? []}
        keyExtractor={(f) => f.path}
        numColumns={3}
        columnWrapperStyle={{ gap: GAP }}
        contentContainerStyle={{ gap: GAP, paddingBottom: 110 }}
        showsVerticalScrollIndicator={false}
        initialNumToRender={24}
        windowSize={5}
        ListHeaderComponent={
          <View style={{ gap: 16, marginBottom: 8 }}>
            <Header title={group ? groupName(group) : t.tools.photos} subtitle={files ? t.tools.photosCount(files.length) : undefined} />
            {error ? <Text style={[ty.small, { color: C.danger }]}>{error}</Text> : null}
            {!files && !error ? <Text style={ty.small}>…</Text> : null}
          </View>
        }
        renderItem={({ item, index }) => (
          <Pressable onPress={() => setOpen({ index, tv: false })} accessibilityRole="imagebutton" accessibilityLabel={item.name}>
            <PcThumb file={item} size={cell} />
          </Pressable>
        )}
      />
      {files && open ? (
        <TvRemote items={items} start={open.index} startOnTv={open.tv} title={group ? groupName(group) : ''} onClose={() => setOpen(null)} />
      ) : null}
      {/* Toujours visible en bas, même en descendant dans le mois : c'est là qu'on met sur la télé. */}
      {tvAvailable && files?.length && !open ? (
        <View style={{ position: 'absolute', left: 20, right: 20, bottom: 24 }}>
          <MainButton label={t.tools.tvShowMonth} icon="television-play" onPress={() => setOpen({ index: 0, tv: true })} />
        </View>
      ) : null}
    </Screen>
  );
}
