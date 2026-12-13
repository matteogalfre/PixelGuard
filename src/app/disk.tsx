import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Pressable, Text, View } from 'react-native';

import { cleanDiskFolder, watcherStale, type ExternalDrive } from '../diskReport';
import { ago, lang, t } from '../i18n';
import { humanBytes } from '../logic';
import { errorMessage } from '../native';
import { readDiskReport, requestDisk, sentSince, type DiskReport } from '../pcTools';
import { prepFingerprint, usePrepServer } from '../prepServer';
import { useApp } from '../state';
import { diskLine } from '../ui/diskLine';
import { C, Card, Dot, Field, Header, Icon, MainButton, Screen, t as ty, tap } from '../ui/kit';

const size = (n: number) => humanBytes(n, lang);
const DEFAULT_FOLDER = 'PixelGuard';

/** La surveillance n'est pas (ou plus) à jour sur le PC : le téléphone donne lui-même le fichier. */
function Install({ old }: { old: boolean }) {
  const address = usePrepServer(true);
  return (
    <Card style={{ gap: 10 }}>
      <Icon name="harddisk" size={26} color={C.accent} />
      <Text style={ty.h3}>{old ? t.tools.diskOld : t.tools.diskNone}</Text>
      <Text style={ty.body}>{t.tools.diskHow}</Text>
      {t.tools.diskSteps(address).map((step, i) => (
        <View key={step} style={{ flexDirection: 'row', gap: 10 }}>
          <Text style={[ty.h3, { color: C.accent, width: 18 }]}>{i + 1}</Text>
          <Text style={[ty.body, { flex: 1 }]} selectable>{step}</Text>
        </View>
      ))}
      {address ? <Text style={ty.hint} selectable>{t.prepPrint(prepFingerprint)}</Text> : null}
    </Card>
  );
}

/** Choisir un disque branché sur le PC, puis le dossier où ranger les photos dessus. */
function Picker({ report, onSend, busy }: { report: DiskReport; onSend: (d: ExternalDrive, folder: string) => void; busy: boolean }) {
  const [drive, setDrive] = useState<ExternalDrive | null>(report.drives.length === 1 ? report.drives[0] : null);
  const [folder, setFolder] = useState(DEFAULT_FOLDER);
  const clean = cleanDiskFolder(folder);

  if (!report.drives.length) {
    return (
      <Card style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <Icon name="usb" size={22} color={C.muted} />
        <Text style={[ty.body, { flex: 1 }]}>{t.tools.diskNoDrive}</Text>
      </Card>
    );
  }
  return (
    <View style={{ gap: 10 }}>
      <Text style={ty.label}>{t.tools.diskDrives}</Text>
      {report.drives.map((d) => {
        const on = drive?.letter === d.letter;
        return (
          <Card
            key={d.letter}
            onPress={() => {
              tap();
              setDrive(d);
            }}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 12, borderColor: on ? C.accent : undefined }}
          >
            <Icon name={on ? 'radiobox-marked' : 'harddisk'} size={22} color={on ? C.accent : C.muted} />
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={ty.h3} numberOfLines={1}>{d.label || t.tools.disk}</Text>
              <Text style={ty.small}>{t.tools.diskDriveLine(d.letter, size(d.free), size(d.size))}</Text>
            </View>
          </Card>
        );
      })}
      {drive ? (
        <>
          <Text style={ty.label}>{t.tools.diskFolderTitle}</Text>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {[...new Set([DEFAULT_FOLDER, ...drive.folders])].map((f) => {
              const on = folder === f;
              return (
                <Pressable
                  key={f}
                  onPress={() => {
                    tap();
                    setFolder(f);
                  }}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: on }}
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 6,
                    paddingHorizontal: 12,
                    minHeight: 40,
                    borderRadius: 20,
                    backgroundColor: on ? C.selected : C.surfaceHi,
                    borderWidth: 1,
                    borderColor: on ? C.accent : C.line,
                  }}
                >
                  <Icon name="folder-outline" size={16} color={on ? C.accent : C.muted} />
                  <Text style={[ty.small, { color: on ? C.text : C.muted }]}>{f}</Text>
                </Pressable>
              );
            })}
          </View>
          <Field label={t.tools.diskNewFolder} value={folder} onChangeText={setFolder} placeholder={t.tools.diskFolderPh} autoCapitalize="none" />
          {!clean ? <Text style={[ty.small, { color: C.warn }]}>{t.tools.diskBadFolder}</Text> : null}
          <MainButton
            label={t.tools.diskSend(clean ?? folder)}
            icon="harddisk-plus"
            onPress={() => clean && onSend(drive, clean)}
            disabled={!clean}
            busy={busy}
          />
        </>
      ) : null}
    </View>
  );
}

export default function Disk() {
  const app = useApp();
  const [report, setReport] = useState<DiskReport | null | undefined>(undefined);
  const [error, setError] = useState('');
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  // Demande envoyée : on retient la dernière demande que le PC avait traitée (son heure à lui), et
  // le choix se referme quand elle change. Jamais l'heure du téléphone contre celle du PC.
  const [sent, setSent] = useState<{ before: string } | null>(null);
  const sentAt = sent ? 1 : 0;
  const alive = useRef(true);

  const load = useCallback(
    async (fresh: boolean) => {
      try {
        const r = await readDiskReport(app.pc, app.password, fresh);
        if (!alive.current) return;
        setReport(r);
        setError('');
      } catch (e) {
        if (!alive.current) return;
        // PC injoignable : on ne conclut pas que la surveillance manque, on dit l'erreur.
        setError(errorMessage(e));
      }
    },
    [app.pc, app.password],
  );

  useFocusEffect(
    useCallback(() => {
      alive.current = true;
      load(true);
      // Relu toutes les 20 s tant que l'écran est ouvert : copie en cours, demande en attente.
      const timer = setInterval(() => load(true), 20_000);
      return () => {
        alive.current = false;
        clearInterval(timer);
      };
    }, [load]),
  );

  // La demande est traitée : on referme le choix du disque.
  useEffect(() => {
    if (report && sent && report.requestAt && report.requestAt !== sent.before) {
      setSent(null);
      setPicking(false);
    }
  }, [report, sent]);

  async function send(r: Parameters<typeof requestDisk>[2]) {
    setBusy(true);
    try {
      await requestDisk(app.pc, app.password, r);
      setSent({ before: report?.requestAt ?? '' });
    } catch (e) {
      Alert.alert('PixelGuard', errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  function confirmStop() {
    Alert.alert(t.tools.diskStop, t.tools.diskStopConfirm, [
      { text: t.cancel, style: 'cancel' },
      { text: t.tools.diskStop, style: 'destructive', onPress: () => send({ action: 'stop' }) },
    ]);
  }

  const line = diskLine(report);
  const since = report ? sentSince(report, app.history) : 0;
  const outcome = report?.request ? t.tools.diskRequest[report.request] : '';
  const showPicker = !!report?.watcher && (!report.configured || picking);

  return (
    <Screen>
      <Header title={t.tools.disk} subtitle={report?.configured && report.path ? t.tools.diskFolder(report.label, report.path) : undefined} />
      {error ? <Text style={[ty.small, { color: C.danger }]}>{error}</Text> : null}
      {report === undefined && !error ? <Text style={ty.small}>…</Text> : null}

      {report === null || (report && !report.watcher) ? <Install old={!!report} /> : null}

      {report ? (
        <Card style={{ gap: 8 }}>
          <Text style={[ty.h2, { color: line.color }]}>{line.text}</Text>
          {report.configured ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Dot color={report.present ? C.ok : C.faint} />
              <Text style={ty.small}>
                {report.present
                  ? t.tools.diskPlugged
                  : report.lastSeen
                    ? t.tools.diskUnplugged(ago(Date.parse(report.lastSeen)))
                    : t.tools.diskNever}
              </Text>
            </View>
          ) : null}
          {report.watcher && report.checkedAt && !watcherStale(report) ? (
            <Text style={ty.small}>{t.tools.diskWatcher(ago(Date.parse(report.checkedAt)))}</Text>
          ) : null}
          {report.configured && report.lastSync && !report.syncing ? <Text style={ty.small}>{t.tools.diskCopied(report.copied)}</Text> : null}
          {report.configured && !report.present && since > 0 ? <Text style={ty.hint}>{t.tools.diskSince(since)}</Text> : null}
          {sentAt ? <Text style={[ty.small, { color: C.accent }]}>{t.tools.diskSent}</Text> : outcome ? <Text style={ty.small}>{outcome}</Text> : null}
        </Card>
      ) : null}

      {report && showPicker ? <Picker report={report} busy={busy} onSend={(d, folder) => send({ action: 'set', letter: d.letter, label: d.label, folder })} /> : null}

      {report?.watcher && report.configured && !picking ? (
        <View style={{ gap: 10 }}>
          <MainButton label={t.tools.diskChange} kind="ghost" icon="swap-horizontal" onPress={() => setPicking(true)} />
          <MainButton label={t.tools.diskStop} kind="ghost" icon="close-circle-outline" onPress={confirmStop} busy={busy} />
        </View>
      ) : null}

      {report?.configured ? (
        <Card style={{ gap: 8 }}>
          <Text style={ty.label}>{t.tools.verifyTitle}</Text>
          {report.diskFree >= 0 ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Icon name="harddisk" size={16} color={C.muted} />
              <Text style={ty.small}>{t.tools.diskSpaceLine(size(report.diskFree), size(report.diskSize))}</Text>
            </View>
          ) : null}
          <Text style={ty.body}>
            {report.verifyRunning
              ? t.tools.verifyRunning(report.verifyDone, report.verifyTotal)
              : report.verifyAt
                ? t.tools.verifyLast(ago(Date.parse(report.verifyAt)))
                : t.tools.verifyNever}
          </Text>
          {report.verifyBad.length ? (
            <>
              <Text style={[ty.h3, { color: C.danger }]}>{t.tools.verifyBad(report.verifyBad.length)}</Text>
              {report.verifyBad.slice(0, 30).map((f) => (
                <Text key={f} style={ty.mono} numberOfLines={1}>{f}</Text>
              ))}
              <Text style={ty.hint}>{t.tools.verifyBadHint}</Text>
            </>
          ) : null}
        </Card>
      ) : null}

      {report?.failed.length ? (
        <Card style={{ gap: 6, borderColor: C.warnLine }}>
          <Text style={[ty.h3, { color: C.warn }]}>{t.tools.diskFailed(report.failed.length)}</Text>
          {report.failed.slice(0, 30).map((f) => (
            <Text key={f} style={ty.mono} numberOfLines={1}>{f}</Text>
          ))}
        </Card>
      ) : null}
      {report?.damaged.length ? (
        <Card style={{ gap: 6, borderColor: C.warnLine }}>
          <Text style={[ty.h3, { color: C.danger }]}>{t.tools.diskDamaged(report.damaged.length)}</Text>
          {report.damaged.slice(0, 30).map((f) => (
            <Text key={f} style={ty.mono} numberOfLines={1}>{f}</Text>
          ))}
        </Card>
      ) : null}
      {report?.missingSample.length && !report.syncing ? (
        <Card style={{ gap: 6 }}>
          <Text style={ty.label}>{t.tools.diskMissingList}</Text>
          {report.missingSample.slice(0, 50).map((f) => (
            <Text key={f} style={ty.mono} numberOfLines={1}>{f}</Text>
          ))}
        </Card>
      ) : null}
    </Screen>
  );
}
