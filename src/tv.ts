// Les photos du PC sur la télé, en DLNA (UPnP) : trouver la télé sur le Wi-Fi, lui donner l'adresse
// d'une photo ou d'une vidéo servie par le téléphone, et la piloter. Repris de Watch List.
// Tout le réseau passe par le natif (Android seulement pour l'instant).
import { Platform } from 'react-native';

import { t } from './i18n';
import { Pg } from './native';

export type TvService = { type: string; url: string };
export type TvDevice = {
  id: string;
  name: string;
  model: string;
  location: string;
  host: string;
  avt: TvService;
  rc: TvService | null;
};

export const tvAvailable = Platform.OS === 'android' && !!Pg.tvSearch && !!Pg.tvHttp && !!Pg.tvStart && !!Pg.tvPrepare;

export class TvError extends Error {
  constructor(message: string, readonly code: number | null = null) {
    super(message);
  }
}

const decode = (s: string) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const tag = (xml: string, name: string): string | null => {
  const m = new RegExp(`<(?:\\w+:)?${name}[^>]*>([\\s\\S]*?)</(?:\\w+:)?${name}>`, 'i').exec(xml || '');
  return m ? decode(m[1].trim()) : null;
};
const esc = (s: string | number) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const originOf = (u: string) => /^(https?:\/\/[^/]+)/i.exec(u)?.[1] ?? '';
export const hostOfUrl = (u: string) => /^https?:\/\/([^:/]+)/i.exec(u || '')?.[1] ?? '';

/** Une adresse du réseau de la maison : 10.x, 172.16-31.x, 192.168.x, 169.254.x. */
export const isLocalHost = (h: string) =>
  /^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)\d{1,3}\.\d{1,3}(\.\d{1,3})?$/.test(h) && h.split('.').length === 4;

function resolveUrl(path: string, base: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  if (path.startsWith('/')) return originOf(base) + path;
  return base.replace(/[^/]*$/, '') + path;
}

async function http(url: string, method: 'GET' | 'POST', headers: Record<string, string> = {}, body = '', timeoutMs = 6000) {
  if (!Pg.tvHttp) throw new TvError(t.err.unsupported);
  return Pg.tvHttp(url, method, headers, body, timeoutMs);
}

/**
 * Lit la description d'un appareil et le garde s'il sait afficher (AVTransport). Un appareil qui
 * annonce une adresse hors du Wi-Fi, ou des commandes vers une autre machine que lui, est ignoré.
 */
export async function describe(location: string): Promise<TvDevice | null> {
  const host = hostOfUrl(location);
  if (!isLocalHost(host) || !/^http:\/\//i.test(location)) return null;
  const res = await http(location, 'GET', {}, '', 4000);
  if (res.status !== 200) return null;
  const xml = res.body;
  const urlBase = tag(xml, 'URLBase');
  const base = urlBase ? (urlBase.endsWith('/') ? urlBase : `${urlBase}/`) : `${originOf(location)}/`;
  let avt: TvService | null = null;
  let rc: TvService | null = null;
  const re = /<service>([\s\S]*?)<\/service>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const type = tag(m[1], 'serviceType') ?? '';
    const control = tag(m[1], 'controlURL');
    if (!control) continue;
    const url = resolveUrl(control, base);
    if (hostOfUrl(url) !== host) continue;
    if (type.startsWith('urn:schemas-upnp-org:service:AVTransport')) avt = { type, url };
    if (type.startsWith('urn:schemas-upnp-org:service:RenderingControl')) rc = { type, url };
  }
  if (!avt) return null;
  return {
    id: tag(xml, 'UDN') ?? location,
    name: tag(xml, 'friendlyName') ?? 'TV',
    model: [tag(xml, 'manufacturer'), tag(xml, 'modelName')].filter(Boolean).join(' '),
    location,
    host,
    avt,
    rc,
  };
}

/** Les télés (lecteurs DLNA) qui répondent sur le Wi-Fi. */
export async function discover(timeoutMs = 3500): Promise<TvDevice[]> {
  if (!Pg.tvSearch) return [];
  const answers = await Pg.tvSearch(timeoutMs);
  const devices = await Promise.all(answers.map((a) => describe(a.location).catch(() => null)));
  const unique = new Map<string, TvDevice>();
  for (const d of devices) if (d) unique.set(d.id, d);
  return [...unique.values()];
}


async function soap(service: TvService, action: string, args: Record<string, string | number> = {}): Promise<string> {
  const body =
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
    `<s:Body><u:${action} xmlns:u="${service.type}">` +
    Object.entries(args)
      .map(([k, v]) => `<${k}>${esc(v)}</${k}>`)
      .join('') +
    `</u:${action}></s:Body></s:Envelope>`;
  const res = await http(service.url, 'POST', { 'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `"${service.type}#${action}"` }, body);
  if (res.status < 200 || res.status >= 300) {
    const code = Number(tag(res.body, 'errorCode')) || null;
    // La raison en clair quand on la connaît ; sinon le détail technique, utile pour comprendre.
    const known = code ? t.err.upnp[code] : undefined;
    throw new TvError(known ?? `${action} · ${code ?? res.status}`, code);
  }
  return res.body;
}

export type TvItem = { url: string; title: string; mime: string; size: number; video: boolean };

/** Donne une photo ou une vidéo à la télé et lance l'affichage. */
export async function show(d: TvDevice, item: TvItem): Promise<void> {
  const flags = item.video
    ? 'DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000'
    : 'DLNA.ORG_PN=JPEG_LRG;DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=00f00000000000000000000000000000';
  const cls = item.video ? 'object.item.videoItem' : 'object.item.imageItem.photo';
  const meta =
    '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" xmlns:dlna="urn:schemas-dlna-org:metadata-1-0/">' +
    `<item id="0" parentID="-1" restricted="1"><dc:title>${esc(item.title)}</dc:title><upnp:class>${cls}</upnp:class>` +
    `<res protocolInfo="http-get:*:${item.mime}:${flags}"${item.size > 0 ? ` size="${Math.round(item.size)}"` : ''}>${esc(item.url)}</res></item></DIDL-Lite>`;
  // Une vidéo en cours se coupe d'abord ; pour une photo, certaines télés refusent Stop : sans gravité.
  await soap(d.avt, 'Stop', { InstanceID: 0 }).catch(() => {});
  await soap(d.avt, 'SetAVTransportURI', { InstanceID: 0, CurrentURI: item.url, CurrentURIMetaData: meta });
  try {
    await soap(d.avt, 'Play', { InstanceID: 0, Speed: 1 });
  } catch (e) {
    // Certaines télés lancent l'affichage seules et refusent alors Play (701).
    const st = await status(d).catch(() => null);
    if (!st || !['PLAYING', 'TRANSITIONING', 'PAUSED_PLAYBACK'].includes(st.state)) throw e;
  }
}

export const play = (d: TvDevice) => soap(d.avt, 'Play', { InstanceID: 0, Speed: 1 });
export const pause = (d: TvDevice) => soap(d.avt, 'Pause', { InstanceID: 0 });
export const stop = (d: TvDevice) => soap(d.avt, 'Stop', { InstanceID: 0 });

export type TvStatus = { state: string; error: boolean };

/** PLAYING, PAUSED_PLAYBACK, STOPPED, TRANSITIONING, NO_MEDIA_PRESENT… */
export async function status(d: TvDevice): Promise<TvStatus> {
  const info = await soap(d.avt, 'GetTransportInfo', { InstanceID: 0 });
  return {
    state: tag(info, 'CurrentTransportState') ?? 'UNKNOWN',
    error: /ERROR/i.test(tag(info, 'CurrentTransportStatus') ?? ''),
  };
}

// ---------------------------------------------------------------- la télé retenue

const SAVED = 'tv.json';

export async function savedTv(): Promise<TvDevice | null> {
  try {
    const raw = await Pg.loadText(SAVED);
    const d = raw ? (JSON.parse(raw) as TvDevice) : null;
    return d && d.avt && isLocalHost(d.host) ? d : null;
  } catch {
    return null;
  }
}

export async function saveTv(d: TvDevice | null): Promise<void> {
  await Pg.saveText(SAVED, d ? JSON.stringify(d) : '').catch(() => {});
}

/** La télé retenue si elle répond encore (sa description), sinon null. */
export async function stillThere(d: TvDevice): Promise<TvDevice | null> {
  return describe(d.location).catch(() => null);
}
