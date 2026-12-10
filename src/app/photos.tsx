import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';

import { t } from '../i18n';
import { errorMessage } from '../native';
import { groupName, pcPhotoGroups, rememberGroups, stopTools } from '../pcTools';
import { useApp } from '../state';
import { C, Card, Header, Icon, Screen, t as ty } from '../ui/kit';
import type { FolderGroup } from '../logic';

/** Les mois (et autres dossiers) qui ont des photos sur le PC. */
export default function Photos() {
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
    <Screen>
      <Header title={t.tools.photos} subtitle={t.tools.photosText} />
      {error ? <Text style={[ty.small, { color: C.danger }]}>{error}</Text> : null}
      {!groups && !error ? <Text style={ty.small}>{t.tools.photosScanning}</Text> : null}
      {groups && !groups.length ? <Text style={ty.sub}>{t.tools.photosEmpty}</Text> : null}
      {groups?.map((g, i) => (
        <Card
          key={`${g.key}:${g.label}`}
          onPress={() => router.push({ pathname: '/photos-month', params: { i: String(i) } })}
          style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 14 }}
        >
          <Icon name={g.key ? 'calendar-month-outline' : 'folder-outline'} size={22} color={C.accent} />
          <View style={{ flex: 1 }}>
            <Text style={ty.h3} numberOfLines={1}>{groupName(g)}</Text>
            <Text style={ty.small}>{t.tools.photosCount(g.count)}</Text>
          </View>
          <Icon name="chevron-right" size={20} color={C.muted} />
        </Card>
      ))}
    </Screen>
  );
}
