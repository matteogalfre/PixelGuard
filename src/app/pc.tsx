import { Redirect, router, useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import { t } from '../i18n';
import { useApp } from '../state';
import { savedTv, saveTv, tvAvailable, type TvDevice } from '../tv';
import { Icon, C, Card, F, Header, MainButton, Screen, t as ty, tap } from '../ui/kit';

// Les réglages : tes PC (où part la prochaine sauvegarde, en ajouter, en modifier) et la télé.
export default function Pcs() {
  const app = useApp();
  const [tv, setTv] = useState<TvDevice | null>(null);
  // La télé retenue, relue au retour sur l'écran (elle a pu changer depuis la télécommande).
  useFocusEffect(
    useCallback(() => {
      if (!tvAvailable) return;
      let alive = true;
      savedTv().then((d) => alive && setTv(d));
      return () => {
        alive = false;
      };
    }, []),
  );
  if (app.ready && app.pcs.length === 0) return <Redirect href="/pc-edit?id=new" />;

  return (
    <Screen>
      <Header title={t.pcsTitle} subtitle={t.pcsSub} />
      {app.pcs.map((p) => {
        const on = p.id === app.pc.id;
        return (
          // Deux boutons côte à côte, pas l'un dans l'autre : le lecteur d'écran atteint les deux.
          <View
            key={p.id}
            style={{
              flexDirection: 'row', alignItems: 'center', borderRadius: 20, overflow: 'hidden',
              backgroundColor: on ? C.selected : C.surface,
              borderWidth: 1, borderColor: on ? C.accent : C.line,
            }}
          >
            <Pressable
              onPress={() => {
                tap();
                app.setActivePc(p.id);
              }}
              accessibilityRole="radio"
              accessibilityState={{ selected: on, checked: on }}
              accessibilityLabel={p.name || p.host}
              style={({ pressed }) => ({
                flex: 1, flexDirection: 'row', alignItems: 'center', gap: 14, padding: 16,
                backgroundColor: pressed ? C.surfaceHi : 'transparent',
              })}
            >
              <Icon name={on ? 'radiobox-marked' : 'radiobox-blank'} size={22} color={on ? C.accent : C.faint} />
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={[ty.h3, on && { color: C.accent }]} numberOfLines={1}>{p.name || p.host}</Text>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <Icon name={p.encrypt ? 'lock' : 'lock-open-variant-outline'} size={13} color={C.muted} />
                  <Text style={ty.small} numberOfLines={1}>
                    {p.share}{p.folder ? ` › ${p.folder}` : ''}{on ? ` · ${t.active}` : ''}
                  </Text>
                </View>
              </View>
            </Pressable>
            <Pressable
              onPress={() => {
                tap();
                router.push(`/pc-edit?id=${p.id}`);
              }}
              accessibilityRole="button"
              accessibilityLabel={`${t.edit} ${p.name || p.host}`}
              style={({ pressed }) => ({
                minHeight: 44, alignSelf: 'stretch', paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center',
                backgroundColor: pressed ? C.surfaceHi : 'transparent',
              })}
            >
              <Text style={{ color: C.accent, fontFamily: F.semi }}>{t.edit}</Text>
            </Pressable>
          </View>
        );
      })}
      <MainButton label={t.addPc} kind="ghost" icon="plus" onPress={() => router.push('/pc-edit?id=new')} />
      {tvAvailable ? (
        <>
          <Text style={[ty.label, { marginTop: 8 }]}>{t.tools.tvSection}</Text>
          <Card onPress={() => router.push('/phone-photos')} style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
            <Icon name="television-play" size={24} color={C.accent} />
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={ty.h3}>{t.tools.tvRow}</Text>
              <Text style={ty.small} numberOfLines={2}>{tv ? t.tools.tvSaved(tv.name) : t.tools.tvRowSub}</Text>
            </View>
            <Icon name="chevron-right" size={22} color={C.muted} />
          </Card>
          {tv ? (
            <Pressable
              onPress={() => {
                tap();
                saveTv(null).then(() => setTv(null));
              }}
              accessibilityRole="button"
              hitSlop={10}
              style={{ alignSelf: 'flex-start', minHeight: 32, justifyContent: 'center' }}
            >
              <Text style={[ty.small, { color: C.accent, fontFamily: F.semi }]}>{t.tools.tvForget}</Text>
            </Pressable>
          ) : null}
        </>
      ) : null}
      <Card onPress={() => router.push('/about')} style={{ flexDirection: 'row', alignItems: 'center', gap: 14, marginTop: 8 }}>
        <Icon name="information-outline" size={22} color={C.accent} />
        <Text style={[ty.h3, { flex: 1 }]}>{t.aboutRow}</Text>
        <Icon name="chevron-right" size={22} color={C.muted} />
      </Card>
    </Screen>
  );
}
