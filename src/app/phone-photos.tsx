import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';

import { galleryAlbums, galleryMedia } from '../gallery';
import { shortMonth, t } from '../i18n';
import { yearMonthOf } from '../logic';
import { errorMessage } from '../native';
import { useApp } from '../state';
import { C, Card, Header, Icon, Screen, t as ty } from '../ui/kit';

type Month = { key: number; count: number; cover: string };

/** Les photos du téléphone mois par mois (tous les albums), pour les voir en grand ou sur la télé. */
export default function PhonePhotos() {
  const app = useApp();
  const configured = !!(app.pc.host && app.pc.share);
  const [months, setMonths] = useState<Month[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    (async () => {
      const albums = await galleryAlbums();
      const all = await galleryMedia(albums.map((a) => a.id));
      const map = new Map<number, Month>();
      for (const m of all) {
        const [y, mo] = yearMonthOf(m);
        const k = y * 100 + mo;
        const row = map.get(k) ?? { key: k, count: 0, cover: m.uri };
        row.count++;
        map.set(k, row);
      }
      if (alive) setMonths([...map.values()].sort((a, b) => b.key - a.key));
    })().catch((e) => alive && setError(errorMessage(e)));
    return () => {
      alive = false;
    };
  }, []);

  return (
    <Screen>
      <Header title={t.tools.tvRow} subtitle={t.tools.phonePhotosText} />
      {configured ? (
        <Card onPress={() => router.push('/photos')} style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <Icon name="desktop-tower-monitor" size={22} color={C.accent} />
          <View style={{ flex: 1 }}>
            <Text style={ty.h3}>{t.tools.pcPhotosRow}</Text>
            <Text style={ty.small}>{t.tools.pcPhotosRowSub}</Text>
          </View>
          <Icon name="chevron-right" size={20} color={C.muted} />
        </Card>
      ) : null}
      <Text style={ty.label}>{t.tools.phonePhotos}</Text>
      {error ? <Text style={[ty.small, { color: C.danger }]}>{error}</Text> : null}
      {!months && !error ? <Text style={ty.small}>…</Text> : null}
      {months && !months.length ? <Text style={ty.sub}>{t.tools.phoneEmpty}</Text> : null}
      {months?.map((m) => (
        <Card
          key={m.key}
          onPress={() => router.push({ pathname: '/phone-month', params: { k: String(m.key) } })}
          style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 14 }}
        >
          <Icon name="calendar-month-outline" size={22} color={C.accent} />
          <View style={{ flex: 1 }}>
            <Text style={ty.h3}>{shortMonth(m.key)}</Text>
            <Text style={ty.small}>{t.tools.photosCount(m.count)}</Text>
          </View>
          <Icon name="chevron-right" size={20} color={C.muted} />
        </Card>
      ))}
    </Screen>
  );
}
