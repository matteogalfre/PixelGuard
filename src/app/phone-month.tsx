import { useLocalSearchParams } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { FlatList, Pressable, Text, useWindowDimensions, View } from 'react-native';

import { galleryAlbums, galleryMedia } from '../gallery';
import { shortMonth, t } from '../i18n';
import { yearMonthOf } from '../logic';
import { errorMessage, type MediaItem } from '../native';
import { fromPhone } from '../show';
import { tvAvailable } from '../tv';
import { ItemThumb } from '../ui/ItemThumb';
import { C, Header, MainButton, Screen, t as ty } from '../ui/kit';
import { TvRemote } from '../ui/TvRemote';

const GAP = 8;

/** Les photos d'un mois du téléphone, en grille ; en grand ou sur la télé. */
export default function PhoneMonth() {
  const { k } = useLocalSearchParams<{ k: string }>();
  const key = Number(k);
  const { width } = useWindowDimensions();
  const [media, setMedia] = useState<MediaItem[] | null>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<{ index: number; tv: boolean } | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      const albums = await galleryAlbums();
      const all = await galleryMedia(albums.map((a) => a.id));
      const mine = all
        .filter((m) => {
          const [y, mo] = yearMonthOf(m);
          return y * 100 + mo === key;
        })
        .sort((a, b) => (a.taken || a.modified) - (b.taken || b.modified));
      if (alive) setMedia(mine);
    })().catch((e) => alive && setError(errorMessage(e)));
    return () => {
      alive = false;
    };
  }, [key]);

  const items = useMemo(() => (media ?? []).map(fromPhone), [media]);
  const cell = Math.floor((width - 40 - GAP * 2) / 3);

  return (
    <Screen scroll={false}>
      <FlatList
        data={items}
        keyExtractor={(m) => m.id}
        numColumns={3}
        columnWrapperStyle={{ gap: GAP }}
        contentContainerStyle={{ gap: GAP, paddingBottom: 110 }}
        showsVerticalScrollIndicator={false}
        initialNumToRender={24}
        windowSize={5}
        ListHeaderComponent={
          <View style={{ gap: 16, marginBottom: 8 }}>
            <Header title={key ? shortMonth(key) : t.tools.phonePhotos} subtitle={media ? t.tools.photosCount(media.length) : undefined} />
            {error ? <Text style={[ty.small, { color: C.danger }]}>{error}</Text> : null}
            {!media && !error ? <Text style={ty.small}>…</Text> : null}
          </View>
        }
        renderItem={({ item, index }) => (
          <Pressable onPress={() => setOpen({ index, tv: false })} accessibilityRole="imagebutton" accessibilityLabel={item.name}>
            <ItemThumb item={item} size={cell} />
          </Pressable>
        )}
      />
      {open && items.length ? (
        <TvRemote items={items} start={open.index} startOnTv={open.tv} title={key ? shortMonth(key) : ''} onClose={() => setOpen(null)} />
      ) : null}
      {/* Toujours visible en bas, même en descendant dans le mois : c'est là qu'on met sur la télé. */}
      {tvAvailable && items.length && !open ? (
        <View style={{ position: 'absolute', left: 20, right: 20, bottom: 24 }}>
          <MainButton label={t.tools.tvShowMonth} icon="television-play" onPress={() => setOpen({ index: 0, tv: true })} />
        </View>
      ) : null}
    </Screen>
  );
}
