import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { Image } from 'expo-image';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, Modal, Pressable, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { t } from '../i18n';
import { errorMessage, Pg } from '../native';
import { bufferForTv, prepareItem, type Prepared, type ShowItem } from '../show';
import { useApp } from '../state';
import {
  discover,
  pause as tvPause,
  play as tvPlay,
  savedTv,
  saveTv,
  show as tvShow,
  status as tvStatus,
  stillThere,
  stop as tvStopShow,
  tvAvailable,
  TvError,
  type TvDevice,
} from '../tv';
import { Bar, C, Icon, MainButton, Segmented, t as ty, tap } from './kit';
import { ItemThumb } from './ItemThumb';

type Phase = 'off' | 'searching' | 'none' | 'pick' | 'on';

const STRIP = 64;
const DELAYS = [5, 8, 15];

const tvMessage = (e: unknown) => (e instanceof TvError ? t.tools.tvRefused(e.message) : errorMessage(e));

/**
 * Les photos d'un mois en grand, et la télécommande de la télé : la photo affichée, celle qui
 * suit (en aperçu, déjà préparée), le ruban de tout le mois, précédente, suivante et diaporama.
 * Sans télé, la même chose sur le téléphone.
 */
export function TvRemote({ items, start, startOnTv, title, onClose }: { items: ShowItem[]; start: number; startOnTv: boolean; title: string; onClose: () => void }) {
  const app = useApp();
  const insets = useSafeAreaInsets();
  const [index, setIndex] = useState(start);
  const [ready, setReady] = useState(-1);
  const [phase, setPhase] = useState<Phase>('off');
  const [devices, setDevices] = useState<TvDevice[]>([]);
  const [device, setDevice] = useState<TvDevice | null>(null);
  const [base, setBase] = useState('');
  const [shown, setShown] = useState<Record<number, string>>({});
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [slideshow, setSlideshow] = useState(false);
  const [delay, setDelay] = useState(8);
  const [videoPaused, setVideoPaused] = useState(false);
  // Copie d'une vidéo du PC avant de l'envoyer à la télé : de 0 à 1, null hors copie.
  const [loading, setLoading] = useState<number | null>(null);
  // Vidéo convertie pour la télé (tournée, HEVC) plutôt que seulement copiée.
  const [converting, setConverting] = useState(false);
  const preps = useRef(new Map<number, Promise<Prepared>>());
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const strip = useRef<FlatList<ShowItem>>(null);
  const mounted = useRef(true);
  const swipe = useRef<{ x: number; y: number } | null>(null);
  // Vidéos qu'on a choisi de lancer sans attendre leur conversion (id), et de quoi relancer.
  const asIs = useRef(new Set<string>());
  const [retry, setRetry] = useState(0);
  // Tant qu'une télé est branchée : Wi-Fi tenu et service de premier plan (Android), pour que la
  // télé continue d'être servie écran éteint ou appli en arrière-plan. Pris une fois, rendu une fois.
  const holding = useRef(false);
  const hold = (on: boolean, name = '') => {
    if (on === holding.current) return;
    holding.current = on;
    Pg.holdWifi(on);
    if (on) Pg.startTransferService(t.tools.tvNotifTitle, t.tools.tvOn(name), t.tools.tvStop);
    else Pg.stopTransferService(t.tools.tvNotifTitle, '');
  };
  // Android prépare chaque photo à l'avance ; ailleurs (iPhone), une seule à la fois.
  const ahead = !!Pg.tvPrepare;
  // Une photo du téléphone, sans télé : rien à préparer, on montre l'originale.
  const direct = (it: ShowItem) => !!it.phone && !device;

  const prepare = useCallback(
    (i: number): Promise<Prepared> => {
      let p = preps.current.get(i);
      if (p) return p;
      p = prepareItem(app.pc, app.password, items[i]);
      preps.current.set(i, p);
      p.then((r) => {
        const uri = r.uri;
        // Sans préparation à l'avance, l'aperçu précédent est effacé : on ne garde que le dernier.
        if (uri && mounted.current) setShown((s) => (ahead ? { ...s, [i]: uri } : { [i]: uri }));
      }).catch(() => preps.current.delete(i));
      // Le téléphone garde 16 fichiers préparés : on oublie ceux qui sont loin.
      for (const k of [...preps.current.keys()]) {
        if (Math.abs(k - i) > 6) {
          preps.current.delete(k);
          setShown((s) => {
            if (!(k in s)) return s;
            const n = { ...s };
            delete n[k];
            return n;
          });
        }
      }
      return p;
    },
    [items, ahead, app.pc, app.password],
  );

  // La photo choisie : préparée, montrée sur la télé (les commandes passent l'une après l'autre),
  // puis les suivantes préparées pour arriver sans attendre.
  useEffect(() => {
    let alive = true;
    setError('');
    setReady(-1);
    setLoading(null);
    const f = items[index];
    const video = f.video;
    // Une vidéo du PC pour la télé : copiée en entier sur le téléphone d'abord, sinon elle saccade.
    // Une vidéo pour la télé : copiée (PC) et convertie si besoin (tournée, HEVC), du PC ou du téléphone.
    const buffering = !!(device && base && video && (f.pc ? Pg.tvBufferVideo : Pg.tvBufferLocal));
    (async () => {
      let p: Prepared;
      if (direct(f)) p = { uri: f.video ? null : (f.phone ?? null), token: null, mime: '', size: f.size };
      else if (buffering) {
        setLoading(0);
        p = await bufferForTv(
          app.pc,
          app.password,
          f,
          (r, convert) => {
            if (!alive) return;
            setLoading(r);
            setConverting(convert);
          },
          () => alive,
          !asIs.current.has(f.id),
        );
        if (alive) setLoading(null);
      } else p = await prepare(index);
      if (!alive) return;
      if (device && base && p.token) {
        // L'extension aide certaines télés à reconnaître le type (photo toujours en JPEG).
        const ext = video && p.mime === 'video/mp4' ? 'mp4' : video ? (/\.([a-z0-9]{1,5})$/i.exec(f.name)?.[1] ?? 'mp4').toLowerCase() : 'jpg';
        const url = `${base}${p.token}.${ext}`;
        const job = queue.current.then(() => (alive ? tvShow(device, { url, title: f.name, mime: p.mime, size: p.size, video }) : null));
        queue.current = job.catch(() => {});
        await job;
      }
      if (!alive) return;
      setVideoPaused(false);
      setReady(index);
      if (ahead) {
        for (const k of [index + 1, index + 2, index - 1]) {
          if (!alive) break;
          if (k >= 0 && k < items.length && !direct(items[k])) await prepare(k).catch(() => {});
        }
      }
    })().catch((e) => {
      if (!alive) return;
      setLoading(null);
      setError(tvMessage(e));
      setSlideshow(false);
    });
    if (items.length > 1) strip.current?.scrollToIndex({ index, viewPosition: 0.5, animated: true });
    return () => {
      alive = false;
      // Passé à autre chose : la copie de cette vidéo s'arrête (même si la télé la lisait déjà).
      if (buffering) Pg.tvCancel?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index, device, base, items, prepare, ahead, retry]);

  const go = useCallback(
    (i: number) => {
      setNote('');
      if (i < 0) return;
      if (i >= items.length) {
        setSlideshow(false);
        setNote(t.tools.tvLast);
        return;
      }
      setIndex(i);
    },
    [items.length],
  );

  // Diaporama : une photo reste `delay` secondes ; une vidéo sur la télé passe jusqu'au bout.
  useEffect(() => {
    if (!slideshow || ready !== index) return;
    const next = () => go(index + 1);
    if (device && items[index].video) {
      let playing = false;
      const since = Date.now();
      const timer = setInterval(async () => {
        const st = await tvStatus(device).catch(() => null);
        if (!st) return;
        if (st.state === 'PLAYING' || st.state === 'PAUSED_PLAYBACK' || st.state === 'TRANSITIONING') playing = true;
        else if ((playing || Date.now() - since > 15000) && (st.state === 'STOPPED' || st.state === 'NO_MEDIA_PRESENT')) {
          clearInterval(timer);
          next();
        }
      }, 2000);
      return () => clearInterval(timer);
    }
    const timer = setTimeout(next, delay * 1000);
    return () => clearTimeout(timer);
  }, [slideshow, ready, index, delay, device, items, go]);

  const connectTo = useCallback(async (d: TvDevice) => {
    const startServer = Pg.tvStart;
    if (!startServer) return;
    const srv = await startServer(d.host);
    if (!srv.ip) throw new Error(t.tools.tvNone);
    await saveTv(d);
    if (!mounted.current) return;
    hold(true, d.name);
    setBase(`http://${srv.ip}:${srv.port}/m/`);
    setDevice(d);
    setPhase('on');
  }, []);

  /** Cherche les télés ; `fresh` : sans reprendre la télé retenue (pour en changer). */
  const findTv = useCallback(
    async (fresh: boolean) => {
      setError('');
      setPhase('searching');
      try {
        const saved = fresh ? null : await savedTv();
        const again = saved ? await stillThere(saved) : null;
        if (again) return await connectTo(again);
        const found = await discover();
        if (!mounted.current) return;
        if (!found.length) return setPhase('none');
        if (found.length === 1 && !fresh) return await connectTo(found[0]);
        setDevices(found);
        setPhase('pick');
      } catch (e) {
        if (!mounted.current) return;
        setPhase('off');
        setError(tvMessage(e));
      }
    },
    [connectTo],
  );

  useEffect(() => {
    mounted.current = true;
    activateKeepAwakeAsync('pixelguard-tv').catch(() => {});
    if (startOnTv && tvAvailable) findTv(false);
    // « Arrêter » dans la notification : la télé s'arrête, on reste sur le téléphone.
    const sub = Pg.addListener('onStopRequested', (e) => (!e?.owner || e.owner === t.tools.tvNotifTitle) && leaveRef.current());
    return () => {
      mounted.current = false;
      sub.remove();
      Promise.resolve(deactivateKeepAwake('pixelguard-tv')).catch(() => {});
      hold(false);
      Pg.tvStop?.().catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** La télé arrête d'afficher ; on reste sur le téléphone. */
  const leaveTv = () => {
    const d = device;
    setSlideshow(false);
    setDevice(null);
    setBase('');
    setPhase('off');
    hold(false);
    if (d) queue.current = queue.current.then(() => tvStopShow(d).catch(() => {}));
  };

  const leaveRef = useRef(leaveTv);
  leaveRef.current = leaveTv;

  const close = () => {
    if (device) {
      const d = device;
      queue.current.then(() => tvStopShow(d).catch(() => {}));
    }
    onClose();
  };

  const toggleVideo = async () => {
    if (!device) return;
    tap();
    try {
      if (videoPaused) await tvPlay(device);
      else await tvPause(device);
      setVideoPaused(!videoPaused);
    } catch (e) {
      setError(tvMessage(e));
    }
  };

  const f = items[index];
  const next = index + 1 < items.length ? index + 1 : -1;
  const video = f.video;
  // Ce qu'on montre d'un élément : sa version préparée, sinon la photo du téléphone elle-même.
  const look = (i: number) => shown[i] ?? (items[i].phone && !items[i].video ? items[i].phone : undefined);
  const busy = ready !== index;

  return (
    <Modal visible animationType="slide" onRequestClose={close} statusBarTranslucent>
      <View style={{ flex: 1, backgroundColor: C.bg, paddingTop: insets.top + 8, paddingBottom: insets.bottom + 12, gap: 12 }}>
        {/* En-tête : fermer, où on en est, et la télé */}
        <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, gap: 12 }}>
          <Pressable onPress={close} accessibilityRole="button" accessibilityLabel={t.close} hitSlop={14}>
            <Icon name="close" size={28} color={C.text} />
          </Pressable>
          <View style={{ flex: 1 }}>
            <Text style={ty.h3} numberOfLines={1}>{title}</Text>
            <Text style={ty.small} numberOfLines={1}>{`${t.tools.tvPosition(index + 1, items.length)} · ${f.name}`}</Text>
          </View>
          {tvAvailable ? (
            <Pressable
              onPress={() => (phase === 'on' ? findTv(true) : findTv(false))}
              accessibilityRole="button"
              accessibilityLabel={phase === 'on' && device ? `${t.tools.tvOn(device.name)}, ${t.tools.tvChange}` : t.tools.photosTv}
              hitSlop={10}
              style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 16, borderWidth: 1, borderColor: phase === 'on' ? C.accent : C.line }}
            >
              <Icon name={phase === 'on' ? 'television' : 'television-off'} size={18} color={phase === 'on' ? C.accent : C.muted} />
              <Text style={[ty.small, { color: phase === 'on' ? C.accent : C.muted, maxWidth: 110 }]} numberOfLines={1}>
                {phase === 'on' && device ? device.name : t.tools.tvPhoneOnly}
              </Text>
            </Pressable>
          ) : null}
        </View>

        {/* La photo affichée (sur la télé, ou ici). Glisser du doigt : précédente, suivante. Un simple
            toucher ne change plus de photo : une photo montrée à la télé reste tant qu'on ne bouge pas. */}
        <View
          style={{ flex: 1, marginHorizontal: 12 }}
          onTouchStart={(e) => {
            swipe.current = { x: e.nativeEvent.pageX, y: e.nativeEvent.pageY };
          }}
          onTouchEnd={(e) => {
            const from = swipe.current;
            swipe.current = null;
            if (!from) return;
            const dx = e.nativeEvent.pageX - from.x;
            const dy = e.nativeEvent.pageY - from.y;
            if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) go(dx < 0 ? index + 1 : index - 1);
          }}
        >
          {look(index) ? (
            <Image source={{ uri: look(index) }} style={{ width: '100%', height: '100%' }} contentFit="contain" transition={120} />
          ) : (
            <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
              <ItemThumb item={f} size={180} radius={16} />
            </View>
          )}
          {busy ? (
            <View style={{ position: 'absolute', top: 10, right: 10, flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: 'rgba(0,0,0,0.55)', borderRadius: 12, paddingHorizontal: 10, paddingVertical: 5 }}>
              <ActivityIndicator size="small" color="#FFFFFF" />
              <Text style={[ty.small, { color: '#FFFFFF' }]}>
                {loading != null ? (converting ? t.tools.tvConverting : t.tools.tvLoadingVideo)(Math.floor(loading * 100)) : t.tools.tvPreparing}
              </Text>
            </View>
          ) : phase === 'on' ? (
            <View style={{ position: 'absolute', top: 10, right: 10, backgroundColor: 'rgba(0,0,0,0.55)', borderRadius: 12, paddingHorizontal: 10, paddingVertical: 5 }}>
              <Text style={[ty.small, { color: '#FFFFFF' }]}>{t.tools.tvNow}</Text>
            </View>
          ) : null}
        </View>

        <View style={{ paddingHorizontal: 16, gap: 10 }}>
          {/* Pas encore sur la télé : le bouton se voit tout de suite, sous la photo. */}
          {tvAvailable && phase !== 'on' ? (
            <MainButton icon="television-play" label={t.tools.photosTv} onPress={() => findTv(false)} disabled={phase === 'searching'} />
          ) : null}
          {loading != null ? (
            <View style={{ gap: 6 }} accessible accessibilityLabel={(converting ? t.tools.tvConverting : t.tools.tvLoadingVideo)(Math.floor(loading * 100))}>
              <Bar value={loading} height={6} />
              <Text style={[ty.small, { textAlign: 'center' }]}>{converting ? t.tools.tvConvertHint : t.tools.tvLoadingHint}</Text>
              {converting ? (
                <>
                  <MainButton
                    kind="ghost"
                    icon="play-outline"
                    label={t.tools.tvAsIs}
                    onPress={() => {
                      tap();
                      asIs.current.add(items[index].id);
                      setConverting(false);
                      setRetry((n) => n + 1);
                    }}
                  />
                  <Text style={[ty.hint, { textAlign: 'center' }]}>{t.tools.tvAsIsHint}</Text>
                </>
              ) : null}
            </View>
          ) : video && phase === 'on' ? (
            <Text style={[ty.small, { textAlign: 'center' }]}>{t.tools.tvVideo}</Text>
          ) : null}
          {error ? <Text style={[ty.small, { color: C.danger, textAlign: 'center' }]}>{error}</Text> : null}
          {note ? <Text style={[ty.small, { color: C.muted, textAlign: 'center' }]}>{note}</Text> : null}

          {/* À suivre : la prochaine, en aperçu */}
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
            {next >= 0 ? (
              <Pressable onPress={() => go(next)} accessibilityRole="button" accessibilityLabel={`${t.tools.tvNext} : ${items[next].name}`} style={{ flexDirection: 'row', alignItems: 'center', gap: 12, flex: 1 }}>
                <ItemThumb item={items[next]} uri={look(next)} size={72} radius={10} />
                <View style={{ flex: 1 }}>
                  <Text style={ty.label}>{t.tools.tvNext}</Text>
                  <Text style={ty.small} numberOfLines={1}>{items[next].name}</Text>
                </View>
              </Pressable>
            ) : (
              <Text style={[ty.small, { flex: 1 }]}>{t.tools.tvLast}</Text>
            )}
          </View>

          {/* Tout le mois, la photo affichée encadrée */}
          <FlatList
            ref={strip}
            data={items}
            horizontal
            keyExtractor={(x) => x.id}
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ gap: 6 }}
            getItemLayout={(_, i) => ({ length: STRIP + 6, offset: (STRIP + 6) * i, index: i })}
            initialScrollIndex={Math.max(0, start - 2)}
            windowSize={5}
            renderItem={({ item, index: i }) => (
              <Pressable
                onPress={() => go(i)}
                accessibilityRole="button"
                accessibilityLabel={item.name}
                accessibilityState={{ selected: i === index }}
                style={{ borderRadius: 10, borderWidth: 2, borderColor: i === index ? C.accent : 'transparent', opacity: i < index ? 0.55 : 1 }}
              >
                <ItemThumb item={item} uri={look(i)} size={STRIP - 4} radius={8} />
              </Pressable>
            )}
          />

          {/* Précédente et suivante. Rien ne change tout seul : seul le diaporama, lancé exprès, avance. */}
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 48 }}>
            <Pressable onPress={() => go(index - 1)} disabled={index === 0} accessibilityRole="button" accessibilityLabel={t.tools.tvPrev} hitSlop={12}>
              <Icon name="skip-previous" size={40} color={index === 0 ? C.faint : C.text} />
            </Pressable>
            <Pressable onPress={() => go(index + 1)} disabled={next < 0} accessibilityRole="button" accessibilityLabel={t.tools.tvNextBtn} hitSlop={12}>
              <Icon name="skip-next" size={40} color={next < 0 ? C.faint : C.text} />
            </Pressable>
          </View>
          <MainButton
            kind="ghost"
            icon={slideshow ? 'stop' : 'play-box-multiple-outline'}
            label={slideshow ? t.tools.tvSlideshowStop : t.tools.tvSlideshowStart}
            onPress={() => {
              tap();
              setNote('');
              setSlideshow(!slideshow);
            }}
          />
          {slideshow ? (
            <>
              <Text style={[ty.small, { textAlign: 'center' }]}>{t.tools.tvSlideshowOn(delay)}</Text>
              <Segmented options={DELAYS.map((d) => ({ value: d, label: t.tools.tvEvery(d) }))} value={delay} onChange={setDelay} />
            </>
          ) : null}
          {video && phase === 'on' ? (
            <MainButton kind="ghost" icon={videoPaused ? 'play' : 'pause'} label={videoPaused ? t.tools.tvPlay : t.tools.tvPause} onPress={toggleVideo} />
          ) : null}
          {phase === 'on' ? <MainButton kind="ghost" icon="television-off" label={t.tools.tvStop} onPress={leaveTv} /> : null}
        </View>

        {/* Recherche et choix de la télé, par-dessus */}
        {phase === 'searching' || phase === 'none' || phase === 'pick' ? (
          <View style={{ position: 'absolute', left: 0, right: 0, bottom: 0, backgroundColor: C.bg2, borderTopLeftRadius: 22, borderTopRightRadius: 22, padding: 20, paddingBottom: insets.bottom + 20, gap: 12, borderTopWidth: 1, borderColor: C.line }}>
            {phase === 'searching' ? (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <ActivityIndicator color={C.accent} />
                <Text style={ty.body}>{t.tools.tvSearching}</Text>
              </View>
            ) : null}
            {phase === 'none' ? (
              <>
                <Text style={ty.body}>{t.tools.tvNone}</Text>
                <MainButton label={t.tools.tvRetry} icon="refresh" onPress={() => findTv(true)} />
                <MainButton kind="ghost" label={t.tools.tvPhoneOnly} onPress={() => setPhase('off')} />
              </>
            ) : null}
            {phase === 'pick' ? (
              <>
                <Text style={ty.h3}>{t.tools.tvPick}</Text>
                {devices.map((d) => (
                  <Pressable
                    key={d.id}
                    onPress={() => connectTo(d).catch((e) => { setPhase('off'); setError(tvMessage(e)); })}
                    accessibilityRole="button"
                    style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 12, borderTopWidth: 1, borderColor: C.line }}
                  >
                    <Icon name="television" size={22} color={C.accent} />
                    <View style={{ flex: 1 }}>
                      <Text style={ty.h3} numberOfLines={1}>{d.name}</Text>
                      {d.model ? <Text style={ty.small} numberOfLines={1}>{d.model}</Text> : null}
                    </View>
                  </Pressable>
                ))}
                <MainButton kind="ghost" label={t.tools.tvPhoneOnly} onPress={() => setPhase(device ? 'on' : 'off')} />
              </>
            ) : null}
          </View>
        ) : null}
      </View>
    </Modal>
  );
}
