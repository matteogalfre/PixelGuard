import assert from 'node:assert/strict';
import { test } from 'node:test';

import { cleanDiskFolder, diskRequest, parseDiskList, parseDiskReport, parseHashList, spaceProblem, watcherStale } from '../src/diskReport.ts';
import { fromBase64, parseExifDate, rotationFromHead, takenFromHead, thumbnailFromHead, toBase64, utf8, utf8Encode } from '../src/exif.ts';
import { addPresent, decide, folderState, monthOfFolder, quarantinePath, recommendKeep } from '../src/logic.ts';

/** Un début de JPEG avec un EXIF minimal : date de prise de vue et vignette (IFD1). */
function fakeJpeg(date: string, thumb: number[], little = true): Uint8Array {
  const tiff: number[] = [];
  const u16 = (v: number) => (little ? [v & 255, v >> 8] : [v >> 8, v & 255]);
  const u32 = (v: number) =>
    little ? [v & 255, (v >> 8) & 255, (v >> 16) & 255, v >>> 24] : [v >>> 24, (v >> 16) & 255, (v >> 8) & 255, v & 255];
  const entry = (tag: number, type: number, count: number, value: number) => [...u16(tag), ...u16(type), ...u32(count), ...u32(value)];
  const dateBytes = [...date].map((c) => c.charCodeAt(0)).concat(0);
  // Disposition : en-tête (8) | IFD0 à 8 (1 entrée) | IFD Exif à 26 (1 entrée) | IFD1 à 44 (2 entrées) | date à 74 | vignette à 94
  const ifd0 = 8;
  const exif = ifd0 + 2 + 12 + 4;
  const ifd1 = exif + 2 + 12 + 4;
  const dateAt = ifd1 + 2 + 24 + 4;
  const thumbAt = dateAt + dateBytes.length;
  tiff.push(...(little ? [0x49, 0x49] : [0x4d, 0x4d]), ...u16(42), ...u32(ifd0));
  tiff.push(...u16(1), ...entry(0x8769, 4, 1, exif), ...u32(ifd1));
  tiff.push(...u16(1), ...entry(0x9003, 2, dateBytes.length, dateAt), ...u32(0));
  tiff.push(...u16(2), ...entry(0x0201, 4, 1, thumbAt), ...entry(0x0202, 4, 1, thumb.length), ...u32(0));
  tiff.push(...dateBytes, ...thumb);
  const app1 = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
  const len = app1.length + 2;
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe1, len >> 8, len & 255, ...app1, 0xff, 0xd9]);
}

test('base64 et UTF-8 : aller-retour, accents', () => {
  const bytes = new Uint8Array([0, 1, 2, 250, 255, 128, 64]);
  for (let n = 0; n <= bytes.length; n++) {
    const part = bytes.subarray(0, n);
    assert.deepEqual([...fromBase64(toBase64(part))], [...part]);
  }
  assert.equal(toBase64(new Uint8Array([104, 105])), Buffer.from('hi').toString('base64'));
  assert.equal(utf8(new Uint8Array(Buffer.from('\uFEFF2026 Février 📷', 'utf8'))), '2026 Février 📷');
});

test("EXIF : date de prise de vue et vignette, dans les deux ordres d'octets", () => {
  const thumb = [0xff, 0xd8, 1, 2, 3, 0xff, 0xd9];
  for (const little of [true, false]) {
    const jpg = fakeJpeg('2026:11:25 14:03:12', thumb, little);
    assert.equal(takenFromHead(jpg), new Date(2026, 10, 25, 14, 3, 12).getTime());
    assert.deepEqual([...(thumbnailFromHead(jpg) ?? [])], thumb);
  }
  assert.equal(parseExifDate('0000:00:00 00:00:00'), null, 'date vide des appareils sans horloge');
  assert.equal(takenFromHead(new Uint8Array([1, 2, 3])), null);
  // Vignette coupée (le début lu est trop court) : rien plutôt qu'une image cassée.
  const jpg = fakeJpeg('2026:11:25 14:03:12', thumb);
  assert.equal(thumbnailFromHead(jpg.subarray(0, jpg.length - 4)), null);
});

test('vidéo : date de création de la boîte mvhd', () => {
  const secs = Math.round((Date.UTC(2026, 10, 25, 10, 0, 0) - Date.UTC(1904, 0, 1)) / 1000);
  const mvhd = [0, 0, 0, 108, 0x6d, 0x76, 0x68, 0x64, 0, 0, 0, 0, secs >>> 24, (secs >> 16) & 255, (secs >> 8) & 255, secs & 255];
  assert.equal(takenFromHead(new Uint8Array([0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76, ...mvhd])), Date.UTC(2026, 10, 25, 10, 0, 0));
});

test('doublons : garder le bon mois, puis le nom d’origine, puis le chemin le plus court', () => {
  const files = [
    { path: 'Tel/2026 Octobre/IMG_1.jpg', size: 5 },
    { path: 'Tel/2026 Novembre/IMG_1 (1).jpg', size: 5 },
  ];
  assert.deepEqual(recommendKeep(files, 'Tel/2026 Novembre'), { keep: 'Tel/2026 Novembre/IMG_1 (1).jpg', reason: 'month' });
  assert.deepEqual(recommendKeep(files, null), { keep: 'Tel/2026 Octobre/IMG_1.jpg', reason: 'name' });
  const same = [
    { path: 'Tel/a/longer/IMG_2.jpg', size: 1 },
    { path: 'Tel/b/IMG_2.jpg', size: 1 },
  ];
  assert.deepEqual(recommendKeep(same, null), { keep: 'Tel/b/IMG_2.jpg', reason: 'path' });
  assert.equal(quarantinePath('Tel', 'Tel/2026 Octobre/IMG_1.jpg'), 'Tel/_Doublons/2026 Octobre/IMG_1.jpg');
  assert.equal(quarantinePath('', '2026 Octobre/IMG_1.jpg', 2), '_Doublons/2026 Octobre/IMG_1 (2).jpg');
});

test('mois d’un dossier : « 2026 Novembre », « 2026 November », « 2026/11 Novembre »', () => {
  assert.equal(monthOfFolder('2026 Novembre'), 202611);
  assert.equal(monthOfFolder('Camera/2026 November'), 202611);
  assert.equal(monthOfFolder('Photos/2026/02 Février'), 202602);
  assert.equal(monthOfFolder('2026'), null);
  assert.equal(monthOfFolder('Vacances'), null);
  assert.equal(monthOfFolder('2026 Novembre/La Réunion'), 202611, 'sous-dossier rangé dans un mois');
  assert.equal(monthOfFolder('Tel/2026/11 Novembre/Maurice/Plage'), 202611);
  assert.equal(monthOfFolder('2025 Juin Maroc'), 202506, 'un lieu après le mois');
  assert.equal(monthOfFolder('2024 Novembre Dubai'), 202411);
  assert.equal(monthOfFolder('2025 Aout'), 202508, 'sans accent');
  assert.equal(monthOfFolder('2026 Fevrier'), 202602);
  assert.equal(monthOfFolder('snap/memories/2024 juillet'), 202407);
  assert.equal(monthOfFolder('2026 Vacances'), null);
  assert.equal(monthOfFolder('2026 Marsupilami'), null, 'un mot qui commence comme un mois');
});

test('bilan du disque : lu tel que PowerShell l’écrit, refusé sinon', () => {
  const r = parseDiskReport(
    '{"version":1,"label":"Photos","path":"E:\\\\Photos","present":true,"lastSeen":"2026-11-27T10:00:00Z","lastSync":"2026-11-27T10:00:00Z","copied":3,"failed":[],"damaged":["2026 Novembre/x.jpg"],"missing":0,"missingSample":[],"pcFolders":{"2026 Novembre":12},"diskFolders":{"2026 Novembre":"12"}}',
  );
  assert.equal(r?.label, 'Photos');
  assert.equal(r?.path, 'E:\\Photos');
  assert.deepEqual(r?.damaged, ['2026 Novembre/x.jpg']);
  assert.equal(r?.diskFolders['2026 Novembre'], 12);
  assert.equal(parseDiskReport('{"version":3}'), null, 'version inconnue');
  assert.equal(parseDiskReport('pas du json'), null);
});

test('sous-dossier du mois : déjà sur le PC, sans bloquer le nom à la racine', () => {
  const st = folderState([{ name: 'IMG_2.jpg', size: 9 }]);
  addPresent(st, { name: 'IMG_1.jpg', size: 5, sub: 'La Réunion' });
  addPresent(st, { name: 'IMG_2.jpg', size: 7, sub: 'Maurice/Plage' });
  assert.deepEqual(decide('IMG_1.jpg', 5, st), { action: 'skip', remoteName: 'La Réunion/IMG_1.jpg' });
  assert.deepEqual(decide('IMG_1.jpg', 6, st), { action: 'upload', remoteName: 'IMG_1.jpg' }, 'autre fichier : à la racine, nom libre');
  assert.deepEqual(decide('IMG_2.jpg', 7, st), { action: 'skip', remoteName: 'Maurice/Plage/IMG_2.jpg' });
  assert.deepEqual(decide('IMG_2.jpg', 8, st), { action: 'upload', remoteName: 'IMG_2 (1).jpg' });
});

test('bilan v2 : surveillance, disques branchés, copie en cours ; demande du téléphone', () => {
  const r = parseDiskReport(JSON.stringify({
    version: 2, watcher: true, checkedAt: '2026-11-30T10:00:00Z', configured: false, syncing: true, todo: 40, verified: 12,
    drives: [{ letter: 'E', label: 'Photos', size: 1e12, free: 4e11, folders: ['PixelGuard', 'Films'] }, { letter: '??' }],
    request: 'no-drive', requestAt: '2026-11-30T09:58:00Z', error: '',
  }));
  assert.equal(r?.watcher, true);
  assert.equal(r?.configured, false);
  assert.deepEqual(r?.drives.map((d) => d.letter), ['E'], 'lettre invalide écartée');
  assert.deepEqual(r?.drives[0].folders, ['PixelGuard', 'Films']);
  assert.equal(r?.request, 'no-drive');
  assert.equal(r && watcherStale(r, Date.parse('2026-11-30T10:05:00Z')), false);
  assert.equal(r && watcherStale(r, Date.parse('2026-11-30T10:20:00Z')), true, 'plus de passage depuis 20 min');
  assert.equal(parseDiskReport('{"version":1,"lastSync":"x"}')?.configured, true, 'ancien bilan : disque choisi');
  assert.equal(cleanDiskFolder(' Photos/PixelGuard/ '), 'Photos/PixelGuard');
  assert.equal(cleanDiskFolder('..\\Windows'), null);
  assert.equal(cleanDiskFolder('C:/x'), null);
  assert.equal(cleanDiskFolder(''), null);
  const req = JSON.parse(diskRequest({ action: 'set', letter: 'E', label: 'Photos', folder: 'PixelGuard' }));
  assert.equal(req.letter, 'E');
  assert.ok(req.at);
  assert.equal(utf8(utf8Encode('Réunion 📷')), 'Réunion 📷');
});

test('place libre : trop plein, presque plein, ou on ne sait pas', () => {
  const G = 1024 ** 3;
  assert.equal(spaceProblem(10 * G, 5 * G, 1000 * G), 'full');
  assert.equal(spaceProblem(4.5 * G, 5 * G, 1000 * G), 'full', '1 Go de marge');
  assert.equal(spaceProblem(1 * G, 40 * G, 1000 * G), 'low', 'moins de 5 % du disque');
  assert.equal(spaceProblem(1 * G, 300 * G, 1000 * G), null);
  assert.equal(spaceProblem(10 * G, -1, -1), null, 'inconnu : on ne dit rien');
});

test('liste « aussi sur le disque » et nouveaux champs du bilan', () => {
  const set = parseDiskList('﻿2026 Novembre/IMG_1.jpg\r\nTel\\2026 Octobre\\VID_2.MP4\n\n');
  assert.ok(set.has('2026 novembre/img_1.jpg'));
  assert.ok(set.has('tel/2026 octobre/vid_2.mp4'), 'antislash et majuscules');
  assert.equal(set.size, 2);
  const r = parseDiskReport(JSON.stringify({ version: 2, pcFree: 5e10, pcSize: 1e12, diskFree: -1, verifyAt: '2026-11-01T00:00:00Z', verifyRunning: true, verifyDone: 10, verifyTotal: 40, verifyBad: ['a.jpg'], missingBytes: 3e9 }));
  assert.equal(r?.pcFree, 5e10);
  assert.equal(r?.diskFree, -1);
  assert.equal(r?.diskSize, -1, 'absent : inconnu');
  assert.equal(r?.verifyRunning, true);
  assert.deepEqual(r?.verifyBad, ['a.jpg']);
  assert.equal(r?.missingBytes, 3e9);
});

test('photos du PC : mois réunis quel que soit le rangement, autres dossiers à part', async () => {
  const { groupPcFolders, shotKeyFromName, sortShots } = await import('../src/logic.ts');
  const g = groupPcFolders([
    { rel: '2026 Novembre', count: 10 },
    { rel: 'Camera/2026 Novembre', count: 3 },
    { rel: 'Vidéos/2026/11 Novembre', count: 2 },
    { rel: '2025 December', count: 4 },
    { rel: '2026', count: 7 },
    { rel: '', count: 1 },
    { rel: 'Vide', count: 0 },
  ]);
  assert.deepEqual(g.map((x) => [x.key, x.label, x.count]), [[202611, '', 15], [202512, '', 4], [0, '2026', 7], [0, '', 1]]);
  assert.equal(g[0].folders.length, 3);

  assert.equal(shotKeyFromName('IMG_20261105_143012.jpg'), 20261105143012);
  assert.equal(shotKeyFromName('PXL_20261105_143012345.jpg'), 20261105143012);
  assert.equal(shotKeyFromName('IMG-20261105-WA0001.jpg'), 20261105000000);
  assert.equal(shotKeyFromName('2026-11-05 14.30.12.heic'), 20261105143012);
  assert.equal(shotKeyFromName('DSC01234.JPG'), 0);
  const sorted = sortShots([{ name: 'DSC2.JPG' }, { name: 'VID_20261105_090000.mp4' }, { name: 'IMG_20261104_235959.jpg' }, { name: 'DSC10.JPG' }]);
  assert.deepEqual(sorted.map((f) => f.name), ['IMG_20261104_235959.jpg', 'VID_20261105_090000.mp4', 'DSC2.JPG', 'DSC10.JPG']);
});

/** Un début de JPEG dont l'IFD0 ne porte que l'orientation EXIF (0x0112). */
function orientedJpeg(orientation: number, little = true): Uint8Array {
  const u16 = (v: number) => (little ? [v & 255, v >> 8] : [v >> 8, v & 255]);
  const u32 = (v: number) =>
    little ? [v & 255, (v >> 8) & 255, (v >> 16) & 255, v >>> 24] : [v >>> 24, (v >> 16) & 255, (v >> 8) & 255, v & 255];
  const tiff = [...(little ? [0x49, 0x49] : [0x4d, 0x4d]), ...u16(42), ...u32(8), ...u16(1), ...u16(0x0112), ...u16(3), ...u32(1), ...u16(orientation), 0, 0, ...u32(0)];
  const app1 = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
  const len = app1.length + 2;
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe1, len >> 8, len & 255, ...app1, 0xff, 0xd9]);
}

test('orientation EXIF : le quart de tour qui remet la vignette droite', () => {
  for (const little of [true, false]) {
    assert.equal(rotationFromHead(orientedJpeg(1, little)), 0);
    assert.equal(rotationFromHead(orientedJpeg(3, little)), 180);
    assert.equal(rotationFromHead(orientedJpeg(6, little)), 90);
    assert.equal(rotationFromHead(orientedJpeg(8, little)), 270);
  }
  assert.equal(rotationFromHead(fakeJpeg('2026:11:25 14:03:12', [0xff, 0xd8, 0xff, 0xd9])), 0);
  assert.equal(rotationFromHead(new Uint8Array([0xff, 0xd8])), 0);
});

test('empreintes du PC : lignes valides gardées, le reste ignoré', () => {
  const md5 = '5d41402abc4b2a76b9719d911017c592';
  const text = [
    `﻿${md5}\t5\t2026 Novembre/A.jpg`,
    `${md5.toUpperCase()}\t12\t2026 Novembre\\b.jpg`,
    `pasunmd5\t5\tx.jpg`,
    `${md5}\t-3\ty.jpg`,
    `${md5}\t5`,
    `${md5}\t5\t   `,
    '',
  ].join('\r\n');
  const m = parseHashList(text);
  assert.equal(m.size, 2);
  assert.deepEqual(m.get('2026 novembre/a.jpg'), { md5, size: 5 });
  assert.deepEqual(m.get('2026 novembre/b.jpg'), { md5, size: 12 });
});

test('disque dur en pause : connu seulement avec une tâche du PC assez récente', () => {
  const base = { version: 2, watcher: true, checkedAt: new Date().toISOString(), configured: true };
  assert.equal(parseDiskReport(JSON.stringify({ ...base, paused: true }))?.paused, true);
  assert.equal(parseDiskReport(JSON.stringify({ ...base, paused: false }))?.paused, false);
  assert.equal(parseDiskReport(JSON.stringify(base))?.paused, null, 'ancienne tâche : on ne propose pas le choix');
  assert.equal(parseDiskReport(JSON.stringify({ ...base, request: 'paused' }))?.request, 'paused');
});

test('où va la sauvegarde : mode lu dans le bilan, demande « mode »', () => {
  const base = { version: 2, watcher: true, checkedAt: new Date().toISOString(), configured: true };
  assert.equal(parseDiskReport(JSON.stringify({ ...base, mode: 'disk', paused: false }))?.mode, 'disk');
  assert.equal(parseDiskReport(JSON.stringify({ ...base, paused: true }))?.mode, null, 'tâche 0.9.2 : pas de mode');
  assert.equal(parseDiskReport(JSON.stringify({ ...base, mode: 'nimporte' }))?.mode, null);
  assert.equal(parseDiskReport(JSON.stringify({ ...base, request: 'diskonly' }))?.request, 'diskonly');
  assert.deepEqual(
    (({ at, ...rest }) => rest)(JSON.parse(diskRequest({ action: 'mode', mode: 'disk' }))),
    { action: 'mode', mode: 'disk' },
  );
});
