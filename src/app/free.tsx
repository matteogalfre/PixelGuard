import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { useCallback, useEffect, useState } from 'react';
import { Alert, Platform, Pressable, Text, View } from 'react-native';

import {
  findFreeCandidates,
  moveToTrash,
  stop,
  verifyCandidates,
  type FreeCandidate,
  type Progress,
} from '../engine';
import { lang, t } from '../i18n';
import { humanBytes, humanDuration } from '../logic';
import { errorMessage } from '../native';
import { readDiskList, readDiskReport } from '../pcTools';
import { useApp } from '../state';
import { Icon, C, Card, Header, MainButton, Ring, Screen, Segmented, success, t as ty, Thumb } from '../ui/kit';

/** Libère l'écran allumé, sans planter s'il n'avait pas pu être activé. */
function releaseAwake(tag: string) {
  try {
    Promise.resolve(deactivateKeepAwake(tag)).catch(() => {});
  } catch {
    // rien à libérer
  }
}

const size = (n: number) => humanBytes(n, lang);

export default function Free() {
  const app = useApp();
  const [age, setAge] = useState(30);
  const [candidates, setCandidates] = useState<FreeCandidate[] | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  // Disque dur choisi sur ce PC : par défaut, seul ce qui est aussi sur le disque peut partir.
  const [hasDisk, setHasDisk] = useState(false);
  const [diskOnly, setDiskOnly] = useState(true);
  const [notOnDisk, setNotOnDisk] = useState<number | null>(null);

  useEffect(() => {
    let alive = true;
    readDiskReport(app.pc, app.password)
      .then((r) => alive && setHasDisk(!!r?.configured))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [app.pc, app.password]);

  const look = useCallback(async () => {
    setCandidates(null);
    setNotOnDisk(null);
    try {
      const all = await findFreeCandidates(app.pc.id, app.selected, app.kinds, age);
      if (!hasDisk || !diskOnly) return setCandidates(all);
      // La liste écrite par le PC après chaque copie sur le disque : même chemin, même taille.
      const onDisk = await readDiskList(app.pc, app.password).catch(() => null);
      const kept = onDisk ? all.filter((c) => onDisk.has(c.path.toLowerCase())) : [];
      setNotOnDisk(onDisk ? all.length - kept.length : -1);
      setCandidates(kept);
    } catch (e) {
      Alert.alert('PixelGuard', errorMessage(e));
    }
  }, [app.pc, app.password, app.selected, app.kinds, age, hasDisk, diskOnly]);

  useEffect(() => {
    look();
  }, [look]);

  const bytes = (candidates ?? []).reduce((n, c) => n + c.item.size, 0);

  async function free() {
    if (!candidates?.length) return;
    setMessage(null);
    await activateKeepAwakeAsync('pixelguard-free').catch(() => {});
    try {
      const v = await verifyCandidates({ pc: app.pc, password: app.password, candidates, onProgress: setProgress });
      setProgress(null);
      const notes: string[] = [];
      if (!v.cancelled && v.same.length) {
        const gone = await moveToTrash(app.pc.id, v.same);
        const ok = gone.length > 0;
        notes.push(ok ? t.freeDone(gone.length, size(gone.reduce((n, c) => n + c.item.size, 0))) : t.freeRefused);
        if (ok) success();
        const kept = new Set(gone.map((c) => c.item.id));
        const left = v.same.filter((c) => !kept.has(c.item.id)).length;
        if (ok && left) notes.push(t.freeKept(left));
      }
      if (v.different.length) notes.push(t.freeDifferent(v.different.length));
      setMessage(notes.join('\n') || t.freeRefused);
      await look();
      app.refresh();
    } catch (e) {
      Alert.alert('PixelGuard', errorMessage(e));
    } finally {
      releaseAwake('pixelguard-free');
      setProgress(null);
    }
  }

  if (progress) {
    const ratio = progress.totalBytes ? progress.doneBytes / progress.totalBytes : 0;
    const current = progress.live[0];
    return (
      <Screen>
        <View style={{ height: 8 }} />
        <Text style={ty.label}>{t.phase.verify}</Text>
        <View style={{ alignItems: 'center', marginVertical: 8 }}>
          <Ring value={ratio} size={230} stroke={16} label={`${Math.floor(ratio * 100)} %, ${t.files(progress.doneFiles, progress.totalFiles)}`}>
            <Text style={ty.big} maxFontSizeMultiplier={1.3}>{Math.floor(ratio * 100)} %</Text>
            <Text style={ty.small} maxFontSizeMultiplier={1.3}>{t.files(progress.doneFiles, progress.totalFiles)}</Text>
          </Ring>
        </View>
        <Text style={[ty.small, { textAlign: 'center' }]}>
          {size(progress.speed)}/s · {t.left(humanDuration(progress.eta))}
        </Text>
        {current ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
            <Thumb uri={current.uri} size={52} />
            <Text style={[ty.mono, { flex: 1 }]} numberOfLines={1}>{current.name}</Text>
          </View>
        ) : null}
        {Platform.OS === 'ios' ? <Text style={[ty.small, { textAlign: 'center' }]}>{t.keepOpen}</Text> : null}
        <MainButton label={t.stop} kind="ghost" icon="stop-circle-outline" onPress={stop} />
      </Screen>
    );
  }

  return (
    <Screen>
      <Header title={t.freeTitle} subtitle={t.freeText} />
      <Text style={ty.label}>{t.olderThan}</Text>
      <Segmented options={[0, 30, 90, 365].map((d) => ({ value: d, label: t.ages[d] }))} value={age} onChange={setAge} />
      {hasDisk ? (
        <Pressable
          onPress={() => setDiskOnly((v) => !v)}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: diskOnly }}
          style={{ flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 44 }}
        >
          <Icon name={diskOnly ? 'checkbox-marked' : 'checkbox-blank-outline'} size={22} color={diskOnly ? C.accent : C.muted} />
          <View style={{ flex: 1 }}>
            <Text style={ty.body}>{t.freeDiskOnly}</Text>
            <Text style={ty.hint}>{t.freeDiskOnlyHint}</Text>
          </View>
        </Pressable>
      ) : null}
      {notOnDisk === -1 ? <Text style={[ty.small, { color: C.warn }]}>{t.freeNoDiskList}</Text> : null}
      {notOnDisk != null && notOnDisk > 0 ? <Text style={ty.small}>{t.freeNotOnDisk(notOnDisk)}</Text> : null}

      <Card style={{ alignItems: 'center', paddingVertical: 28, gap: 6 }}>
        <Icon name="broom" size={30} color={C.accent2} />
        {candidates == null ? (
          <Text style={ty.small}>…</Text>
        ) : candidates.length ? (
          <>
            <Text style={ty.big} maxFontSizeMultiplier={1.3}>{size(bytes)}</Text>
            <Text style={ty.small}>{t.freeCount(candidates.length)}</Text>
            <View style={{ flexDirection: 'row', marginTop: 8 }}>
              {candidates.slice(0, 6).map((c, i) => (
                <Thumb key={c.item.id} uri={c.item.uri} size={40} radius={20} style={{ marginLeft: i ? -10 : 0, borderWidth: 2, borderColor: C.bg }} />
              ))}
            </View>
          </>
        ) : (
          <Text style={[ty.sub, { textAlign: 'center' }]}>{t.freeNone}</Text>
        )}
      </Card>

      {message ? <Text style={[ty.body, { color: C.ok }]}>{message}</Text> : null}
      {Platform.OS === 'ios' ? <Text style={ty.hint}>{t.freeIosEdits}</Text> : null}

      <MainButton label={t.freeVerify} icon="shield-check-outline" kind="gradient" onPress={free} disabled={!candidates?.length || !app.pc.host} />
    </Screen>
  );
}
