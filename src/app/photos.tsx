import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';

import { galleryAlbums, galleryMedia } from '../gallery';
import { shortMonth, t } from '../i18n';
import { yearMonthOf, type FolderGroup } from '../logic';
import { errorMessage } from '../native';
import { groupName, pcPhotoGroups, rememberGroups, stopTools } from '../pcTools';
import { useApp } from '../state';
import { tvAvailable } from '../tv';
import { C, Card, Header, Icon, Screen, Segmented, t as ty } from '../ui/kit';

type Source = 'phone' | 'pc';

// Le dernier choix, gardé le temps que l'appli reste ouverte.
let lastSource: Source = 'phone';

/**
 * Les photos et vidéos mois par mois, du téléphone ou du PC, au même endroit : touche un mois,
 * puis une photo pour la voir en grand ou montrer le mois sur la télé.
 */
export default function Photos() {
  const app = useApp();
  const params = useLocalSearchParams<{ src?: string }>();
  const hasPc = !!(app.pc.host && app.pc.share);
  const [source, setSource] = useState<Source>(params.src === 'pc' && hasPc ? 'pc' : hasPc ? lastSource : 'phone');
  const pick = (s: Source) => {
    lastSource = s;
    setSource(s);
  };

  return (
    <Screen>
      <Header title={tvAvailable ? t.tools.tvRow : t.tools.photosHub} subtitle={t.tools.photosHubSub} />
      {hasPc ? (
        <Segmented<Source>
          options={[
            { value: 'phone', label: t.tools.srcPhone },
            { value: 'pc', label: t.tools.srcPc },
          ]}
          value={source}
          onChange={pick}
        />
      ) : null}
      {source === 'pc' && hasPc ? <PcMonths /> : <PhoneMonths />}
    </Screen>
  );
}

type Month = { key: number; count: number };

function PhoneMonths() {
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
        const row = map.get(k) ?? { key: k, count: 0 };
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
    <>
      {error ? <Text style={[ty.small, { color: C.danger }]}>{error}</Text> : null}
      {!months && !error ? <Text style={ty.small}>…</Text> : null}
      {months && !months.length ? <Text style={ty.sub}>{t.tools.phoneEmpty}</Text> : null}
      {months?.map((m) => (
        <MonthRow
          key={m.key}
          icon="calendar-month-outline"
          title={shortMonth(m.key)}
          count={m.count}
          onPress={() => router.push({ pathname: '/phone-month', params: { k: String(m.key) } })}
        />
      ))}
    </>
  );
}

function PcMonths() {
  const app = useApp();
  const [groups, setGroups] = useState<FolderGroup[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    pcPhotoGroups(app.pc, app.password)
      .then((g) => {
        rememberGroups(g);
        if (alive) setGroups(g);
      })
      .catch((e) => alive && setError(errorMessage(e)));
    return () => {
      alive = false;
      stopTools();
    };
  }, [app.pc, app.password]);

  return (
    <>
      {error ? <Text style={[ty.small, { color: C.danger }]}>{error}</Text> : null}
      {!groups && !error ? <Text style={ty.small}>{t.tools.photosScanning}</Text> : null}
      {groups && !groups.length ? <Text style={ty.sub}>{t.tools.photosEmpty}</Text> : null}
      {groups?.map((g, i) => (
        <MonthRow
          key={`${g.key}:${g.label}`}
          icon={g.key ? 'calendar-month-outline' : 'folder-outline'}
          title={groupName(g)}
          count={g.count}
          onPress={() => router.push({ pathname: '/photos-month', params: { i: String(i) } })}
        />
      ))}
    </>
  );
}

function MonthRow({ icon, title, count, onPress }: { icon: React.ComponentProps<typeof Icon>['name']; title: string; count: number; onPress: () => void }) {
  return (
    <Card onPress={onPress} style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 14 }}>
      <Icon name={icon} size={22} color={C.accent} />
      <View style={{ flex: 1 }}>
        <Text style={ty.h3} numberOfLines={1}>{title}</Text>
        <Text style={ty.small}>{t.tools.photosCount(count)}</Text>
      </View>
      <Icon name="chevron-right" size={20} color={C.muted} />
    </Card>
  );
}
