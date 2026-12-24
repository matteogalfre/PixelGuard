import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, Text, View } from 'react-native';

import type { DiskMode } from '../diskReport';
import { t } from '../i18n';
import { errorMessage } from '../native';
import { readDiskReport, setDiskMode, shownMode, type DiskReport } from '../pcTools';
import { useApp } from '../state';
import { Icon, C, F, Header, Screen, t as ty, tap } from '../ui/kit';

const MODES: DiskMode[] = ['both', 'pc', 'disk'];
const ICONS: Record<DiskMode, keyof typeof MaterialCommunityIcons.glyphMap> = {
  both: 'content-copy',
  pc: 'monitor',
  disk: 'harddisk',
};

/** PC et disque dur, PC seulement, ou disque dur seulement (le PC sert alors d'attente). */
export default function DestScreen() {
  const app = useApp();
  const [report, setReport] = useState<DiskReport | null | undefined>(undefined);
  const [mode, setMode] = useState<DiskMode | null>(null);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);

  useEffect(() => {
    let alive = true;
    readDiskReport(app.pc, app.password)
      .then((r) => {
        if (!alive) return;
        setReport(r);
        if (r) setMode(shownMode(r));
      })
      .catch((e) => alive && (setReport(null), Alert.alert('PixelGuard', errorMessage(e))));
    return () => {
      alive = false;
    };
  }, [app.pc, app.password]);

  // Une tâche d'avant la 0.9.5 ne sait que mettre le disque en pause.
  const modes = report?.mode == null ? MODES.filter((m) => m !== 'disk') : MODES;

  function send(next: DiskMode) {
    if (!report || busy) return;
    setBusy(true);
    setDiskMode(app.pc, app.password, report, next)
      .then(() => {
        setMode(next);
        setSent(true);
      })
      .catch((e) => Alert.alert('PixelGuard', errorMessage(e)))
      .finally(() => setBusy(false));
  }

  function pick(next: DiskMode) {
    if (next === mode) return;
    tap();
    if (next !== 'disk') return send(next);
    // Des fichiers vont quitter le PC : on le dit avant.
    Alert.alert(t.destDiskConfirm, t.destDiskConfirmText, [
      { text: t.cancel, style: 'cancel' },
      { text: t.destModes.disk[0], onPress: () => send('disk') },
    ]);
  }

  return (
    <Screen>
      <Header title={t.destTitle} subtitle={t.destText} />
      {report === undefined ? <ActivityIndicator color={C.accent} /> : null}
      {report
        ? modes.map((m) => {
            const on = mode === m;
            const [name, hint] = t.destModes[m];
            return (
              <Pressable
                key={m}
                onPress={() => pick(m)}
                disabled={busy}
                accessibilityRole="radio"
                accessibilityState={{ selected: on, checked: on, disabled: busy }}
                style={({ pressed }) => ({
                  flexDirection: 'row', alignItems: 'center', gap: 14, padding: 16, borderRadius: 20,
                  backgroundColor: on ? C.selected : pressed ? C.surfaceHi : C.surface,
                  borderWidth: 1, borderColor: on ? C.accent : C.line,
                })}
              >
                <Icon name={ICONS[m]} size={24} color={on ? C.accent : C.muted} />
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={[ty.h3, on && { color: C.accent }]}>{name}</Text>
                  <Text style={ty.small}>{hint}</Text>
                </View>
                <Icon name={on ? 'radiobox-marked' : 'radiobox-blank'} size={22} color={on ? C.accent : C.faint} />
              </Pressable>
            );
          })
        : null}
      {sent ? <Text style={[ty.hint, { fontFamily: F.regular }]}>{t.destPending}</Text> : null}
      {report && report.mode == null ? <Text style={[ty.hint, { fontFamily: F.regular }]}>{t.destOld}</Text> : null}
    </Screen>
  );
}
