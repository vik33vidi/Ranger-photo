'use strict';

/* PhotoRanger — 100 % local. Aucun appel réseau dans ce fichier. */

const DB_NAME = 'photo-ranger';
const DB_VERSION = 2;
const THUMB_MAX = 400;
const QUICK_TAGS = ['famille', 'amis', 'voyage', 'plage', 'nourriture', 'maison', 'travail', 'animaux', 'fete'];
const DEFAULT_SETTINGS = { categories: [...QUICK_TAGS], thumbSize: 'm' };
let settings = { ...DEFAULT_SETTINGS };

function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem('pr-settings') || 'null');
    if (s && Array.isArray(s.categories)) settings = { ...DEFAULT_SETTINGS, ...s };
  } catch (e) { /* réglages par défaut */ }
}

function saveSettings() {
  try { localStorage.setItem('pr-settings', JSON.stringify(settings)); } catch (e) { /* pas grave */ }
}

function applySettings() {
  const px = settings.thumbSize === 's' ? '80px' : settings.thumbSize === 'l' ? '150px' : '106px';
  document.documentElement.style.setProperty('--cell-min', px);
}

function renderSettings() {
  const box = document.getElementById('set-cats');
  box.innerHTML = '';
  for (const c of settings.categories) {
    const chip = document.createElement('span');
    chip.className = 'chip big accent';
    chip.textContent = c;
    const x = document.createElement('span');
    x.className = 'chip-x';
    x.textContent = '✕';
    x.addEventListener('click', () => {
      settings.categories = settings.categories.filter((v) => v !== c);
      saveSettings();
      renderSettings();
    });
    chip.appendChild(x);
    box.appendChild(chip);
  }
  document.querySelectorAll('#set-sizes .chip').forEach((el) => {
    el.classList.toggle('active', el.dataset.size === settings.thumbSize);
  });
}

function exportData() {
  const data = {
    app: 'PhotoRanger',
    version: 1,
    exportedAt: new Date().toISOString(),
    settings,
    photos: allPhotos.map((p) => ({
      name: p.name, dateTaken: p.dateTaken, tags: p.tags,
      colors: p.colors, type: p.type, width: p.width, height: p.height,
    })),
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'photoranger-sauvegarde-' + new Date().toISOString().slice(0, 10) + '.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

async function importData(file) {
  const result = document.getElementById('set-import-result');
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    if (!data || !Array.isArray(data.photos)) throw new Error('format');
    let merged = 0;
    let restored = 0;
    for (const entry of data.photos) {
      const match = allPhotos.find((p) => p.name === entry.name && Math.abs(p.dateTaken - entry.dateTaken) < 1000);
      if (match) {
        let changed = false;
        for (const t of entry.tags || []) {
          if (!match.tags.includes(t)) { match.tags.push(t); changed = true; }
        }
        if (changed) { await idbPut('photos', match); merged++; }
      } else {
        restored++;
      }
    }
    if (data.settings) {
      settings = { ...DEFAULT_SETTINGS, ...data.settings };
      saveSettings();
      applySettings();
      renderSettings();
    }
    result.textContent = `✅ ${merged} photo(s) retrouvée(s) et mise(s) à jour${restored ? ` · ${restored} photo(s) absentes de l'app (réimportez-les pour leurs tags)` : ''}.`;
    renderFolders();
    renderGalerie();
  } catch (e) {
    result.textContent = '❌ Fichier de sauvegarde illisible. Utilisez un fichier exporté par PhotoRanger.';
  }
}

async function sharePhoto() {
  const photo = allPhotos.find((p) => p.id === lbPhotoId);
  if (!photo) return;
  try {
    if (navigator.canShare && navigator.canShare({ files: [photo.blob] })) {
      await navigator.share({ files: [photo.blob], title: photo.name });
    } else if (navigator.share) {
      await navigator.share({ title: photo.name, text: formatDate(photo.dateTaken) });
    } else {
      alert('Le partage n\'est pas disponible sur ce navigateur.');
    }
  } catch (e) { /* partage annulé par l'utilisateur */ }
}

function idbClear(storeName) {
  return new Promise((resolve, reject) => {
    const req = db.transaction(storeName, 'readwrite').objectStore(storeName).clear();
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}
const NIGHT_BRIGHT = 0.25;
const DUP_HAMMING = 5;
const BLUR_THRESHOLD = 40;
const EVENT_GAP = 36 * 3600 * 1000;

const MONTHS_FR = ['janvier', 'fevrier', 'mars', 'avril', 'mai', 'juin', 'juillet', 'aout', 'septembre', 'octobre', 'novembre', 'decembre'];
const SEASONS = { printemps: [2, 3, 4], ete: [5, 6, 7], automne: [8, 9, 10], hiver: [11, 0, 1] };

const COLOR_RANGES = {
  rouge: [[345, 360], [0, 15]],
  orange: [[15, 45]],
  jaune: [[45, 70]],
  vert: [[70, 165]],
  turquoise: [[165, 195]],
  bleu: [[195, 255]],
  violet: [[255, 290]],
  rose: [[290, 345]],
};

const STOP_WORDS = new Set(['les', 'des', 'une', 'avec', 'sur', 'dans', 'pour', 'par', 'qui', 'que', 'quoi', 'mon', 'mes', 'notre', 'nos', 'votre', 'vos', 'cette', 'ces', 'aux', 'mais', 'plus', 'sans', 'sous', 'entre', 'vers', 'chez', 'photo', 'photos', 'image', 'images', 'dernier', 'derniere', 'annee', 'mois']);

let db = null;
let allPhotos = [];
let folder = 'tout';
let selecting = false;
let selected = new Set();
let events = [];

/* ---------- utilitaires ---------- */

function normalize(s) {
  return s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return 'p-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

function formatDate(ms) {
  return new Date(ms).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });
}

function shortDate(ms) {
  const d = new Date(ms);
  const opts = { day: 'numeric', month: 'short' };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString('fr-FR', opts);
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ---------- performance : cache d'URLs et écritures groupées ---------- */

const thumbUrls = new Map();

function thumbUrl(photo) {
  let u = thumbUrls.get(photo.id);
  if (!u) {
    u = URL.createObjectURL(photo.thumb);
    thumbUrls.set(photo.id, u);
  }
  return u;
}

function idbBulkPut(storeName, values) {
  if (!values.length) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    for (const v of values) store.put(v);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/* ---------- IndexedDB ---------- */

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('photos')) {
        const store = d.createObjectStore('photos', { keyPath: 'id' });
        store.createIndex('dateTaken', 'dateTaken');
        store.createIndex('addedAt', 'addedAt');
      }
      if (!d.objectStoreNames.contains('habits')) {
        d.createObjectStore('habits', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbAll(storeName) {
  return new Promise((resolve, reject) => {
    const req = db.transaction(storeName, 'readonly').objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbPut(storeName, value) {
  return new Promise((resolve, reject) => {
    const req = db.transaction(storeName, 'readwrite').objectStore(storeName).put(value);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

function idbDelete(storeName, key) {
  return new Promise((resolve, reject) => {
    const req = db.transaction(storeName, 'readwrite').objectStore(storeName).delete(key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

function idbBulkDelete(storeName, keys) {
  if (!keys.length) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    for (const k of keys) store.delete(k);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/* ---------- apprentissage des habitudes ---------- */

async function habitInc(key) {
  try {
    const all = await idbAll('habits');
    const habit = all.find((h) => h.key === key) || { key, count: 0 };
    habit.count++;
    habit.last = Date.now();
    await idbPut('habits', habit);
  } catch (e) { /* l'apprentissage ne doit jamais bloquer l'app */ }
}

async function habitTopTags(n) {
  try {
    const all = await idbAll('habits');
    return all
      .filter((h) => h.key.startsWith('tag:') && h.count >= 2)
      .sort((a, b) => b.count - a.count)
      .slice(0, n)
      .map((h) => h.key.slice(4));
  } catch (e) {
    return [];
  }
}

async function habitSummary() {
  try {
    const all = await idbAll('habits');
    const tags = all.filter((h) => h.key.startsWith('tag:'));
    const keep = (all.find((h) => h.key === 'action:keep') || {}).count || 0;
    const del = (all.find((h) => h.key === 'action:delete') || {}).count || 0;
    const total = keep + del;
    let line = '';
    if (tags.length) {
      const top = tags.sort((a, b) => b.count - a.count).slice(0, 3).map((h) => h.key.slice(4)).join(', ');
      line += `🧠 J'ai retenu vos ${tags.length} mot(s)-clé les plus utilisés (${top}) : ils remontent en priorité dans le tri. `;
    }
    if (total >= 5) {
      const pct = Math.round((keep / total) * 100);
      line += `Et je note : vous gardez ${pct} % des photos que vous triez.`;
    }
    return line;
  } catch (e) {
    return '';
  }
}

async function recordTagUse(tag) {
  await habitInc('tag:' + tag);
}

/* ---------- aide et rappels ---------- */

function showHelp() {
  document.getElementById('help-pop').hidden = false;
}

function hideHelp() {
  document.getElementById('help-pop').hidden = true;
}

function showToast(text) {
  document.getElementById('toast-text').textContent = text;
  document.getElementById('toast').hidden = false;
}

function hintOnce(key, text) {
  try {
    if (localStorage.getItem('hint-' + key)) return;
    localStorage.setItem('hint-' + key, '1');
    showToast(text);
  } catch (e) { /* localStorage indisponible : pas grave */ }
}

/* ---------- EXIF ---------- */

function parseExifDate(buffer) {
  try {
    const view = new DataView(buffer);
    if (view.byteLength < 12) return null;
    if (view.getUint16(0) !== 0xffd8) return null;
    let offset = 2;
    while (offset + 4 < view.byteLength) {
      const marker = view.getUint16(offset);
      if ((marker & 0xff00) !== 0xff00) return null;
      const size = view.getUint16(offset + 2);
      if (marker === 0xffe1) {
        const start = offset + 4;
        if (view.getUint32(start) === 0x45786966) {
          return readExifDate(view, start + 2);
        }
      }
      offset += 2 + size;
    }
  } catch (e) {
    return null;
  }
  return null;
}

function readExifDate(view, tiffStart) {
  const little = view.getUint16(tiffStart) === 0x4949;
  const get16 = (o) => view.getUint16(o, little);
  const get32 = (o) => view.getUint32(o, little);

  function findTag(ifdOffset, tag) {
    const count = get16(tiffStart + ifdOffset);
    for (let i = 0; i < count; i++) {
      const entry = tiffStart + ifdOffset + 2 + i * 12;
      if (get16(entry) === tag) return entry;
    }
    return null;
  }

  const ifd0 = get32(tiffStart + 4);
  let entry = findTag(ifd0, 0x8769);
  if (!entry) entry = findTag(ifd0, 0x0132);
  if (!entry) return null;

  let tagId = get16(entry);
  if (tagId === 0x8769) {
    const exifIfd = get32(entry + 8);
    entry = findTag(exifIfd, 0x9003) || findTag(exifIfd, 0x9004) || findTag(ifd0, 0x0132);
    if (!entry) return null;
  }

  const type = get16(entry + 2);
  const num = get32(entry + 4);
  let valueOffset = entry + 8;
  if (type === 2 && num > 4) valueOffset = tiffStart + get32(entry + 8);

  let s = '';
  for (let i = 0; i < Math.min(num, 24); i++) {
    s += String.fromCharCode(view.getUint8(valueOffset + i));
  }
  const m = s.match(/(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return isNaN(d.getTime()) ? null : d.getTime();
}

/* ---------- analyse image ---------- */

async function makeThumb(bitmap) {
  const scale = Math.min(1, THUMB_MAX / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, w, h);
  return await new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.82));
}

async function extractColors(bitmap) {
  const canvas = document.createElement('canvas');
  const size = 64;
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0, size, size);
  const data = ctx.getImageData(0, 0, size, size).data;
  const counts = {};
  let brightSum = 0;
  const total = size * size;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    counts[classifyPixel(r, g, b)] = (counts[classifyPixel(r, g, b)] || 0) + 1;
    brightSum += (Math.max(r, g, b) / 255 + Math.min(r, g, b) / 255) / 2;
  }
  const bright = brightSum / total;
  const colors = Object.entries(counts)
    .filter(([, n]) => n / total > 0.12)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([name]) => name);
  return { colors, bright };
}

async function brightFromBlob(blob) {
  try {
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = 32;
    canvas.height = 32;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0, 32, 32);
    const data = ctx.getImageData(0, 0, 32, 32).data;
    let sum = 0;
    const n = data.length / 4;
    for (let i = 0; i < data.length; i += 4) {
      sum += (Math.max(data[i], data[i + 1], data[i + 2]) / 255 + Math.min(data[i], data[i + 1], data[i + 2]) / 255) / 2;
    }
    bitmap.close && bitmap.close();
    return sum / n;
  } catch (e) {
    return undefined;
  }
}

function classifyPixel(r, g, b) {
  const max = Math.max(r, g, b) / 255;
  const min = Math.min(r, g, b) / 255;
  const l = (max + min) / 2;
  const d = max - min;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  if (l < 0.12) return 'noir';
  if (l > 0.92 && s < 0.2) return 'blanc';
  if (s < 0.12) return 'gris';
  if (l < 0.35 && (max - min) / (max + 0.001) < 0.6) return 'marron';
  let h = 0;
  if (d !== 0) {
    const rn = r / 255, gn = g / 255, bn = b / 255;
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h = Math.round(h * 60);
    if (h < 0) h += 360;
  }
  for (const [name, ranges] of Object.entries(COLOR_RANGES)) {
    for (const [lo, hi] of ranges) {
      if (h >= lo && h < hi) {
        if (name === 'rose' && l < 0.3) return 'violet';
        return name;
      }
    }
  }
  return 'gris';
}

async function analyzeThumb(blob) {
  try {
    const bitmap = await createImageBitmap(blob);
    const c8 = document.createElement('canvas');
    c8.width = 8;
    c8.height = 8;
    const ctx8 = c8.getContext('2d', { willReadFrequently: true });
    ctx8.drawImage(bitmap, 0, 0, 8, 8);
    const d8 = ctx8.getImageData(0, 0, 8, 8).data;
    const gray8 = [];
    for (let i = 0; i < 64; i++) {
      gray8.push(d8[i * 4] * 0.299 + d8[i * 4 + 1] * 0.587 + d8[i * 4 + 2] * 0.114);
    }
    const avg = gray8.reduce((a, b) => a + b, 0) / 64;
    const hash = gray8.map((v) => (v > avg ? '1' : '0')).join('');

    const c64 = document.createElement('canvas');
    c64.width = 64;
    c64.height = 64;
    const ctx64 = c64.getContext('2d', { willReadFrequently: true });
    ctx64.drawImage(bitmap, 0, 0, 64, 64);
    const px = ctx64.getImageData(0, 0, 64, 64).data;
    const gray = new Float32Array(64 * 64);
    for (let i = 0; i < 64 * 64; i++) {
      gray[i] = px[i * 4] * 0.299 + px[i * 4 + 1] * 0.587 + px[i * 4 + 2] * 0.114;
    }
    let sum = 0, sum2 = 0, n = 0;
    for (let y = 1; y < 63; y++) {
      for (let x = 1; x < 63; x++) {
        const i = y * 64 + x;
        const lap = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - 64] - gray[i + 64];
        sum += lap;
        sum2 += lap * lap;
        n++;
      }
    }
    const mean = sum / n;
    const sharp = sum2 / n - mean * mean;
    bitmap.close && bitmap.close();
    return { hash, sharp };
  } catch (e) {
    return { hash: null, sharp: undefined };
  }
}

function isScreenshot(name, hasExif) {
  const n = normalize(name);
  return /screenshot|screen[_ -]?shot|capture[_ -]?d[_ -]?ecran/.test(n) || (!hasExif && /capture/.test(n));
}

/* ---------- importation ---------- */

async function importFiles(fileList) {
  const files = Array.from(fileList);
  const progress = document.getElementById('import-progress');
  progress.hidden = false;
  let imported = 0;
  let skipped = 0;
  let pendingImport = [];
  for (let i = 0; i < files.length; i++) {
    progress.textContent = `Import ${i + 1}/${files.length}…`;
    const file = files[i];
    if (!/^image\//.test(file.type)) { skipped++; continue; }
    try {
      const buffer = await file.arrayBuffer();
      const dateTaken = parseExifDate(buffer);
      const bitmap = await createImageBitmap(new Blob([buffer], { type: file.type }));
      const thumb = await makeThumb(bitmap);
      const analysis = await extractColors(bitmap);
      const sharp = await analyzeThumb(thumb);
      const photo = {
        id: uuid(),
        name: file.name,
        type: isScreenshot(file.name, !!dateTaken) ? 'screenshot' : 'photo',
        dateTaken: dateTaken || file.lastModified || Date.now(),
        dateKnown: !!dateTaken,
        width: bitmap.width,
        height: bitmap.height,
        colors: analysis.colors,
        bright: analysis.bright,
        hash: sharp.hash,
        sharp: sharp.sharp,
        tags: [],
        blob: file,
        thumb,
        addedAt: Date.now(),
      };
      bitmap.close && bitmap.close();
      pendingImport.push(photo);
      if (pendingImport.length >= 10) {
        await idbBulkPut('photos', pendingImport);
        pendingImport.length = 0;
      }
      imported++;
    } catch (e) {
      skipped++;
    }
  }
  await idbBulkPut('photos', pendingImport);
  progress.hidden = true;
  return { imported, skipped };
}

/* ---------- correcteur automatique (distance de Damerau-Levenshtein) ---------- */

function dl(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  const d = [];
  for (let i = 0; i <= m; i++) { d[i] = [i]; }
  for (let j = 0; j <= n; j++) { d[0][j] = j; }
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[m][n];
}

function closest(t, list, max) {
  let best = null;
  for (const w of list) {
    const dist = dl(t, w);
    if (dist <= max && (!best || dist < best.dist)) best = { word: w, dist };
  }
  return best;
}

const COLOR_LIST = Object.keys(COLOR_RANGES).concat(['noir', 'blanc', 'gris', 'marron']);
const SEASON_LIST = Object.keys(SEASONS);

/* ---------- recherche naturelle ---------- */

function parseQuery(raw) {
  let q = normalize(raw || '');
  const f = { years: new Set(), months: new Set(), range: null, colors: [], orientation: null, type: null, tags: [], corrections: [] };

  const now = new Date();
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  if (/\bhier\b/.test(q)) {
    const d = new Date(now); d.setDate(d.getDate() - 1);
    f.range = [startOfDay(d), startOfDay(d) + 86400000];
    q = q.replace('hier', ' ');
  } else if (/aujourd/.test(q)) {
    f.range = [startOfDay(now), startOfDay(now) + 86400000];
    q = q.replace(/aujourd ?hui/, ' ');
  } else if (/cette semaine/.test(q)) {
    const d = new Date(now); d.setDate(d.getDate() - 6);
    f.range = [startOfDay(d), Date.now()];
    q = q.replace('cette semaine', ' ');
  } else if (/mois dernier/.test(q)) {
    f.range = [new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime(), new Date(now.getFullYear(), now.getMonth(), 1).getTime()];
    q = q.replace('mois dernier', ' ');
  } else if (/annee derniere/.test(q)) {
    const y = now.getFullYear() - 1;
    if (f.years.size === 0) f.years.add(y);
    q = q.replace(/annee derniere/, ' ');
  }
  const ilYa = q.match(/il y a (\d+) (jour|semaine|mois|an)s?\b/);
  if (ilYa) {
    const n = +ilYa[1];
    const unit = ilYa[2];
    const from = new Date(now);
    if (unit === 'jour') from.setDate(from.getDate() - n);
    else if (unit === 'semaine') from.setDate(from.getDate() - n * 7);
    else if (unit === 'mois') from.setMonth(from.getMonth() - n);
    else from.setFullYear(from.getFullYear() - n);
    f.range = [from.getTime(), Date.now()];
    q = q.replace(/il y a \d+ (jour|semaine|mois|an)s?/, ' ');
  }

  const tokens = q.split(/[^a-z0-9]+/).filter(Boolean);
  const used = new Array(tokens.length).fill(false);
  tokens.forEach((t, i) => {
    if (used[i] || t.length < 2) return;
    if (/^(19|20)\d{2}$/.test(t)) { f.years.add(+t); used[i] = true; return; }
    if (STOP_WORDS.has(t)) return;

    const month = closest(t, MONTHS_FR, t.length <= 4 ? 1 : 2);
    if (month) {
      f.months.add(MONTHS_FR.indexOf(month.word));
      used[i] = true;
      if (month.dist) f.corrections.push([t, month.word]);
      return;
    }
    const season = closest(t, SEASON_LIST, t.length <= 5 ? 1 : 2);
    if (season) {
      SEASONS[season.word].forEach((m) => f.months.add(m));
      used[i] = true;
      if (season.dist) f.corrections.push([t, season.word]);
      return;
    }
    const color = closest(t, COLOR_LIST, t.length <= 4 ? 1 : 2);
    if (color && !f.colors.includes(color.word)) {
      f.colors.push(color.word);
      used[i] = true;
      if (color.dist) f.corrections.push([t, color.word]);
      return;
    }
    if (dl(t, 'capture') <= 1 || dl(t, 'ecran') <= 2 || dl(t, 'screenshot') <= 3) {
      f.type = 'screenshot';
      used[i] = true;
      return;
    }
    if (dl(t, 'portrait') <= 1 || dl(t, 'vertical') <= 2) { f.orientation = 'portrait'; used[i] = true; return; }
    if (dl(t, 'horizontal') <= 2) { f.orientation = 'landscape'; used[i] = true; return; }
  });

  f.tags = tokens.filter((t, i) => !used[i] && t.length >= 3 && !STOP_WORDS.has(t));
  return f;
}

function photoMatches(photo, f) {
  const d = new Date(photo.dateTaken);
  if (f.years.size && !f.years.has(d.getFullYear())) return false;
  if (f.months.size && !f.months.has(d.getMonth())) return false;
  if (f.range && (photo.dateTaken < f.range[0] || photo.dateTaken > f.range[1])) return false;
  if (f.colors.length && !f.colors.every((c) => photo.colors.includes(c))) return false;
  if (f.orientation) {
    if (f.orientation === 'portrait' && photo.width > photo.height) return false;
    if (f.orientation === 'landscape' && photo.height > photo.width) return false;
  }
  if (f.type && photo.type !== f.type) return false;
  if (f.tags.length) {
    const name = normalize(photo.name);
    const tags = photo.tags.map(normalize);
    for (const t of f.tags) {
      const maxDist = t.length <= 4 ? 1 : 2;
      const hit = tags.some((tag) => tag.includes(t) || dl(t, tag) <= maxDist)
        || name.includes(t)
        || (photo.type === 'screenshot' && /ecran|capture/.test(t));
      if (!hit) return false;
    }
  }
  return true;
}

function describeFilters(f) {
  const parts = [];
  if (f.years.size) parts.push('années ' + [...f.years].join(', '));
  if (f.months.size) parts.push('mois ' + [...f.months].map((m) => MONTHS_FR[m]).join(', '));
  if (f.range) parts.push('période récente');
  if (f.colors.length) parts.push('couleurs ' + f.colors.join(', '));
  if (f.orientation) parts.push(f.orientation === 'portrait' ? 'format portrait' : 'format paysage');
  if (f.type) parts.push('captures d’écran');
  if (f.tags.length) parts.push('mots-clés ' + f.tags.join(', '));
  for (const [wrong, right] of f.corrections) {
    parts.push(`✎ corrigé : « ${wrong} » → ${right}`);
  }
  return parts;
}

/* ---------- dossiers automatiques ---------- */

function folderCounts() {
  const years = {};
  let screenshots = 0, night = 0, dups = 0, blur = 0;
  for (const p of allPhotos) {
    if (p.type === 'screenshot') screenshots++;
    if (typeof p.bright === 'number' && p.bright < NIGHT_BRIGHT) night++;
    if (p.tags.includes('doublon')) dups++;
    if (p.tags.includes('flou')) blur++;
    years[new Date(p.dateTaken).getFullYear()] = (years[new Date(p.dateTaken).getFullYear()] || 0) + 1;
  }
  return { screenshots, night, dups, blur, years };
}

function photoInFolder(p) {
  if (folder === 'tout') return true;
  if (folder === 'screenshots') return p.type === 'screenshot';
  if (folder === 'nuit') return typeof p.bright === 'number' && p.bright < NIGHT_BRIGHT;
  if (folder === 'doublons') return p.tags.includes('doublon');
  if (folder === 'floues') return p.tags.includes('flou');
  if (folder === 'memories') {
    if (p.type === 'screenshot') return false;
    const d = new Date(p.dateTaken);
    const now = new Date();
    return d.getMonth() === now.getMonth() && d.getDate() === now.getDate() && d.getFullYear() < now.getFullYear();
  }
  if (folder.startsWith('event-')) {
    const start = +folder.slice(6);
    const ev = events.find((e) => e.start === start);
    return ev && p.dateTaken >= ev.start && p.dateTaken <= ev.end;
  }
  if (folder.startsWith('year-')) return new Date(p.dateTaken).getFullYear() === +folder.slice(5);
  return true;
}

function renderMemories() {
  const box = document.getElementById('memories');
  const now = new Date();
  const groups = {};
  for (const p of allPhotos) {
    if (p.type === 'screenshot') continue;
    const d = new Date(p.dateTaken);
    if (d.getMonth() === now.getMonth() && d.getDate() === now.getDate() && d.getFullYear() < now.getFullYear()) {
      (groups[d.getFullYear()] = groups[d.getFullYear()] || []).push(p);
    }
  }
  const years = Object.keys(groups).sort().reverse().slice(0, 3);
  if (!years.length) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  box.hidden = false;
  box.innerHTML = '';
  for (const y of years) {
    const n = groups[y].length;
    const ago = now.getFullYear() - y;
    const card = document.createElement('button');
    card.className = 'mem-card';
    card.innerHTML = `📸 <strong>Un jour comme aujourd'hui, en ${y}</strong><span>${n} souvenir${n > 1 ? 's' : ''} · il y a ${ago} an${ago > 1 ? 's' : ''}</span>`;
    card.addEventListener('click', () => {
      folder = 'memories';
      renderFolders();
      renderGalerie();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
    box.appendChild(card);
  }
}

function renderFolders() {
  events = computeEvents();
  const box = document.getElementById('folders');
  const c = folderCounts();
  const chips = [];
  chips.push({ key: 'tout', label: `Tout (${allPhotos.length})` });
  if (c.dups) chips.push({ key: 'doublons', label: `👯 Doublons (${c.dups})` });
  if (c.blur) chips.push({ key: 'floues', label: `💤 Floues (${c.blur})` });
  if (c.screenshots) chips.push({ key: 'screenshots', label: `📱 Captures d'écran (${c.screenshots})` });
  if (c.night) chips.push({ key: 'nuit', label: `🌙 Nuit (${c.night})` });
  Object.keys(c.years).sort().reverse().forEach((y) => {
    chips.push({ key: 'year-' + y, label: `📅 ${y} (${c.years[y]})` });
  });
  box.innerHTML = '';
  for (const chip of chips) {
    const el = document.createElement('span');
    el.className = 'chip clickable' + (folder === chip.key ? ' active' : '');
    el.textContent = chip.label;
    el.addEventListener('click', () => {
      folder = chip.key;
      renderFolders();
      renderGalerie();
    });
    box.appendChild(el);
  }

  const momentsBox = document.getElementById('moments');
  momentsBox.innerHTML = '';
  if (events.length) {
    for (const ev of events.slice(0, 8)) {
      const el = document.createElement('span');
      el.className = 'chip clickable' + (folder === 'event-' + ev.start ? ' active' : '');
      const label = ev.start === ev.end ? shortDate(ev.start) : `${shortDate(ev.start)} → ${shortDate(ev.end)}`;
      el.textContent = `🎯 ${label} (${ev.n})`;
      el.addEventListener('click', () => {
        folder = 'event-' + ev.start;
        renderFolders();
        renderGalerie();
      });
      momentsBox.appendChild(el);
    }
  } else {
    momentsBox.innerHTML = '<span class="muted small">Les moments (vacances, fêtes, sorties…) apparaîtront ici après le rangement intelligent.</span>';
  }
}

function computeEvents() {
  const photos = allPhotos.filter((p) => p.type !== 'screenshot').sort((a, b) => a.dateTaken - b.dateTaken);
  const evs = [];
  let cur = null;
  for (const p of photos) {
    if (cur && p.dateTaken - cur.end <= EVENT_GAP) {
      cur.end = p.dateTaken;
      cur.n++;
    } else {
      cur = { start: p.dateTaken, end: p.dateTaken, n: 1 };
      evs.push(cur);
    }
  }
  return evs.filter((e) => e.n >= 4).sort((a, b) => b.n - a.n);
}

/* ---------- rendu galerie ---------- */

const PAGE_SIZE = 120;
let visibleCount = PAGE_SIZE;
let lastList = [];
let gridSentinel = null;

function buildCell(photo) {
  const cell = document.createElement('div');
  cell.className = 'cell' + (selected.has(photo.id) ? ' selected' : '');
  const img = document.createElement('img');
  img.src = thumbUrl(photo);
  img.alt = photo.name;
  img.loading = 'lazy';
  img.draggable = false;
  cell.appendChild(img);
  if (photo.tags.length) {
    const box = document.createElement('div');
    box.className = 'cell-tags';
    for (const t of photo.tags.slice(0, 2)) {
      const s = document.createElement('span');
      s.className = 'cell-tag';
      s.textContent = t;
      box.appendChild(s);
    }
    cell.appendChild(box);
  }
  cell.addEventListener('click', () => {
    if (selecting) toggleSelect(photo.id);
    else openLightbox(photo.id);
  });
  let pressTimer = null;
  cell.addEventListener('touchstart', () => {
    pressTimer = setTimeout(() => {
      pressTimer = null;
      if (!selecting) setSelecting(true);
      if (!selected.has(photo.id)) toggleSelect(photo.id);
    }, 450);
  }, { passive: true });
  const cancelPress = () => { if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; } };
  cell.addEventListener('touchend', cancelPress);
  cell.addEventListener('touchmove', cancelPress);
  return cell;
}

function currentList() {
  const raw = document.getElementById('search').value;
  const f = parseQuery(raw);
  let list = allPhotos.slice().filter(photoInFolder);
  if (raw.trim().length > 0) list = list.filter((p) => photoMatches(p, f));
  list.sort((a, b) => b.dateTaken - a.dateTaken);
  return { list, f, hasQuery: raw.trim().length > 0 };
}

function renderGalerie() {
  const grid = document.getElementById('grid');
  const emptyMsg = document.getElementById('galerie-empty');
  const chipsBox = document.getElementById('search-chips');
  const { list, f, hasQuery } = currentList();
  visibleCount = PAGE_SIZE;
  lastList = list;

  if (hasQuery) {
    const parts = describeFilters(f);
    chipsBox.hidden = parts.length === 0;
    chipsBox.innerHTML = parts.map((t) => `<span class="chip accent">${esc(t)}</span>`).join('')
      + `<span class="chip">${list.length} résultat${list.length > 1 ? 's' : ''}</span>`;
  } else {
    chipsBox.hidden = true;
  }

  grid.innerHTML = '';
  emptyMsg.hidden = list.length > 0;

  const shown = list.slice(0, visibleCount);
  const frag = document.createDocumentFragment();
  for (const photo of shown) frag.appendChild(buildCell(photo));
  grid.appendChild(frag);

  if (list.length === 0 && allPhotos.length > 0) {
    emptyMsg.textContent = 'Aucune photo ici. Essayez un autre dossier ou une recherche plus simple.';
  } else if (allPhotos.length === 0) {
    emptyMsg.textContent = 'Aucune photo pour l\'instant. Touchez « Importer » : elles restent sur votre téléphone, dans cette application.';
  }
}

function appendNextPage() {
  if (visibleCount >= lastList.length) return;
  const grid = document.getElementById('grid');
  const next = lastList.slice(visibleCount, visibleCount + PAGE_SIZE);
  visibleCount += PAGE_SIZE;
  const frag = document.createDocumentFragment();
  for (const photo of next) frag.appendChild(buildCell(photo));
  grid.appendChild(frag);
}

/* ---------- sélection multiple ---------- */

function setSelecting(on) {
  selecting = on;
  if (!on) selected.clear();
  document.getElementById('btn-select').hidden = on;
  document.getElementById('btn-import').hidden = on;
  document.getElementById('sel-bar').hidden = !on;
  document.getElementById('fab-help').hidden = on;
  updateSelBar();
  renderGalerie();
}

function toggleSelect(id) {
  if (selected.has(id)) selected.delete(id);
  else selected.add(id);
  if (navigator.vibrate) navigator.vibrate(10);
  updateSelBar();
  renderGalerie();
}

function selAll() {
  const { list } = currentList();
  for (const p of list) selected.add(p.id);
  if (navigator.vibrate) navigator.vibrate(15);
  updateSelBar();
  renderGalerie();
}

function updateSelBar() {
  document.getElementById('sel-count').textContent = selected.size + ' sélectionnée' + (selected.size > 1 ? 's' : '');
}

async function selDelete() {
  if (selected.size === 0) return;
  if (!confirm(`Supprimer ${selected.size} copie(s) de l'application ? (les originales restent dans votre galerie Android)`)) return;
  for (const id of [...selected]) {
    await idbDelete('photos', id);
  }
  allPhotos = allPhotos.filter((p) => !selected.has(p.id));
  setSelecting(false);
  renderFolders();
  renderGalerie();
}

async function selTag() {
  if (selected.size === 0) return;
  const value = (prompt(`Mot-clé à ajouter aux ${selected.size} photos sélectionnées :`) || '').trim().toLowerCase();
  if (!value) return;
  for (const p of allPhotos) {
    if (selected.has(p.id) && !p.tags.includes(value)) {
      p.tags.push(value);
      await idbPut('photos', p);
    }
  }
  await recordTagUse(value);
  setSelecting(false);
  renderFolders();
  renderGalerie();
}

/* ---------- lightbox ---------- */

let lbPhotoId = null;
let lbUrl = null;

function openLightbox(id) {
  const photo = allPhotos.find((p) => p.id === id);
  if (!photo) return;
  lbPhotoId = id;
  if (lbUrl) URL.revokeObjectURL(lbUrl);
  lbUrl = URL.createObjectURL(photo.blob);
  document.getElementById('lb-img').src = lbUrl;
  document.getElementById('lb-date').textContent = formatDate(photo.dateTaken) + (photo.dateKnown ? '' : ' (date de fichier)');
  document.getElementById('lb-name').textContent = photo.name + ' · ' + photo.width + '×' + photo.height;
  const colors = document.getElementById('lb-colors');
  colors.innerHTML = '';
  for (const c of photo.colors) {
    const chip = document.createElement('span');
    chip.className = 'chip';
    chip.textContent = c;
    colors.appendChild(chip);
  }
  renderTagsChips(photo, 'lb-tags', true);
  document.getElementById('lightbox').hidden = false;
}

function closeLightbox() {
  document.getElementById('lightbox').hidden = true;
  lbPhotoId = null;
}

function renderTagsChips(photo, boxId, withRemove) {
  const box = document.getElementById(boxId);
  box.innerHTML = '';
  for (const t of photo.tags) {
    const chip = document.createElement('span');
    chip.className = 'chip accent';
    chip.textContent = t;
    if (withRemove) {
      const x = document.createElement('span');
      x.className = 'chip-x';
      x.textContent = '✕';
      x.addEventListener('click', async () => {
        photo.tags = photo.tags.filter((v) => v !== t);
        await idbPut('photos', photo);
        renderTagsChips(photo, boxId, withRemove);
        renderFolders();
        renderGalerie();
      });
      chip.appendChild(x);
    }
    box.appendChild(chip);
  }
}

/* ---------- session de tri ---------- */

const tri = { active: false, pool: [], index: 0, keepCount: 0, deleteCount: 0, packs: [], packIndex: 0 };
let triUrl = null;
let learnedTagsCache = [];

function habitTopTagsSync() {
  return learnedTagsCache;
}

function lotChips() {
  const box = document.getElementById('tri-lots');
  const untagged = allPhotos.filter((p) => p.tags.length === 0);
  const shots = untagged.filter((p) => p.type === 'screenshot');
  const years = {};
  for (const p of untagged) {
    years[new Date(p.dateTaken).getFullYear()] = (years[new Date(p.dateTaken).getFullYear()] || 0) + 1;
  }
  const packs = buildPacks();
  const lots = [
    { key: 'packs', label: `📦 Paquets intelligents (${packs.length})` },
    { key: 'untagged', label: `Photo par photo (${untagged.length})` },
  ];
  if (shots.length) lots.push({ key: 'screenshot', label: `📱 Captures d'écran (${shots.length})` });
  Object.keys(years).sort().reverse().forEach((y) => {
    lots.push({ key: 'year-' + y, label: `📅 ${y} (${years[y]})` });
  });
  box.innerHTML = '';
  for (const lot of lots) {
    const el = document.createElement('span');
    el.className = 'chip clickable big' + (lot.key === 'packs' ? ' learned' : '');
    el.textContent = lot.label;
    el.addEventListener('click', () => startTri(lot.key));
    box.appendChild(el);
  }
  if (packs.length) {
    const desc = document.createElement('p');
    desc.className = 'muted small';
    desc.textContent = '📦 L\'app regroupe toute seule les photos prises ensemble : décidez une fois pour tout le paquet.';
    box.appendChild(desc);
  }
}

function buildPacks() {
  const untagged = allPhotos.filter((p) => p.tags.length === 0).sort((a, b) => a.dateTaken - b.dateTaken);
  const packs = [];
  const used = new Set();
  const withHash = untagged.filter((p) => p.hash);
  for (let i = 0; i < withHash.length; i++) {
    if (used.has(withHash[i].id)) continue;
    const g = [withHash[i]];
    for (let j = i + 1; j < withHash.length; j++) {
      if (!used.has(withHash[j].id) && hamming(withHash[i].hash, withHash[j].hash) <= DUP_HAMMING) {
        g.push(withHash[j]);
      }
    }
    if (g.length >= 2) {
      g.forEach((p) => used.add(p.id));
      packs.push(g);
    }
  }
  const rest = untagged.filter((p) => !used.has(p.id));
  const evs = [];
  let cur = null;
  for (const p of rest) {
    if (cur && p.dateTaken - cur[cur.length - 1].dateTaken <= EVENT_GAP) cur.push(p);
    else { cur = [p]; evs.push(cur); }
  }
  const singles = [];
  for (const e of evs) {
    if (e.length >= 2) packs.push(e);
    else singles.push(...e);
  }
  for (let i = 0; i < singles.length; i += 12) packs.push(singles.slice(i, i + 12));
  return packs.sort((a, b) => a[0].dateTaken - b[0].dateTaken);
}

function setTriMode(mode) {
  const pack = mode === 'pack';
  document.getElementById('tri-pack').hidden = !pack;
  document.getElementById('tri-pack-actions').hidden = !pack;
  document.getElementById('pack-single').hidden = !pack;
  document.getElementById('tri-card').hidden = pack;
  document.getElementById('tri-actions').hidden = pack;
  document.getElementById('tri-quick').hidden = pack;
  document.getElementById('tri-tag-add').hidden = pack;
}

function startTri(lotKey) {
  if (lotKey === 'packs') {
    const packs = buildPacks();
    if (!packs.length) {
      alert('Rien à mettre en paquets : importez des photos non triées !');
      return;
    }
    tri.pool = [];
    tri.packs = packs;
    tri.packIndex = 0;
    tri.keepCount = 0;
    tri.deleteCount = 0;
    tri.active = true;
    document.getElementById('tri-start').hidden = true;
    document.getElementById('tri-session').hidden = false;
    setTriMode('pack');
    showPack();
    return;
  }
  let pool = allPhotos.filter((p) => p.tags.length === 0);
  if (lotKey === 'screenshot') pool = pool.filter((p) => p.type === 'screenshot');
  else if (lotKey.startsWith('year-')) pool = pool.filter((p) => new Date(p.dateTaken).getFullYear() === +lotKey.slice(5));
  pool.sort((a, b) => a.dateTaken - b.dateTaken);
  if (pool.length === 0) {
    alert('Ce lot est déjà vide : rien à trier !');
    return;
  }
  tri.pool = pool;
  tri.index = 0;
  tri.keepCount = 0;
  tri.deleteCount = 0;
  tri.active = true;
  document.getElementById('tri-start').hidden = true;
  document.getElementById('tri-session').hidden = false;
  setTriMode('single');
  buildQuickChips();
  showTriPhoto();
}

function buildQuickChips() {
  const quick = document.getElementById('tri-quick');
  quick.innerHTML = '';
  const learned = habitTopTagsSync();
  const labels = [];
  for (const t of learned) if (!labels.includes(t)) labels.push(t);
  for (const t of settings.categories) {
    if (labels.length >= 12) break;
    if (!labels.includes(t)) labels.push(t);
  }
  for (const t of labels) {
    const el = document.createElement('span');
    el.className = 'chip clickable big' + (learned.includes(t) ? ' learned' : '');
    el.textContent = t;
    el.addEventListener('click', () => triTagValue(t));
    quick.appendChild(el);
  }
  const suggest = document.getElementById('tri-suggest');
  if (learned.length) {
    suggest.hidden = false;
    suggest.textContent = `🧠 Vos mots les plus utilisés (en violet) : ${learned.join(', ')} — je les mets en premier pour vous.`;
  } else {
    suggest.hidden = true;
  }
}

function endTri() {
  tri.active = false;
  document.getElementById('tri-start').hidden = false;
  document.getElementById('tri-session').hidden = true;
  setTriMode('single');
  lotChips();
  renderScore();
  renderFolders();
  renderGalerie();
}

function showPack() {
  if (tri.packIndex >= tri.packs.length) {
    alert(`Paquets terminés : ${tri.keepCount} gardées, ${tri.deleteCount} supprimées. Le reste se trie photo par photo !`);
    endTri();
    return;
  }
  const pack = tri.packs[tri.packIndex];
  const grid = document.getElementById('tri-pack');
  grid.innerHTML = '';
  const shown = pack.slice(0, 24);
  for (const p of shown) {
    const img = document.createElement('img');
    img.src = thumbUrl(p);
    img.alt = p.name;
    img.loading = 'lazy';
    img.draggable = false;
    grid.appendChild(img);
  }
  if (pack.length > 24) {
    const more = document.createElement('span');
    more.className = 'muted small';
    more.textContent = `+ ${pack.length - 24} autres`;
    grid.appendChild(more);
  }
  const d1 = shortDate(pack[0].dateTaken);
  const d2 = shortDate(pack[pack.length - 1].dateTaken);
  document.getElementById('tri-counter').textContent =
    `Paquet ${tri.packIndex + 1} / ${tri.packs.length} · ${pack.length} photo${pack.length > 1 ? 's' : ''} · ${d1 === d2 ? d1 : d1 + ' → ' + d2}`;
  document.getElementById('tri-bar').style.width = (tri.packIndex / tri.packs.length) * 100 + '%';
}

function packKeepAll() {
  if (navigator.vibrate) navigator.vibrate(15);
  tri.keepCount += tri.packs[tri.packIndex].length;
  tri.packIndex++;
  showPack();
}

async function packDeleteAll() {
  const pack = tri.packs[tri.packIndex];
  if (!confirm(`Supprimer les ${pack.length} photo(s) de ce paquet ? (les originales restent dans votre galerie Android)`)) return;
  if (navigator.vibrate) navigator.vibrate(25);
  await idbBulkDelete('photos', pack.map((p) => p.id));
  allPhotos = allPhotos.filter((p) => !pack.some((q) => q.id === p.id));
  tri.deleteCount += pack.length;
  tri.packIndex++;
  showPack();
}

function packSingle() {
  tri.pool = tri.packs[tri.packIndex];
  tri.index = 0;
  setTriMode('single');
  buildQuickChips();
  showTriPhoto();
}

function showTriPhoto() {
  if (tri.index >= tri.pool.length) {
    alert(`Lot terminé : ${tri.keepCount} gardées, ${tri.deleteCount} supprimées.`);
    endTri();
    return;
  }
  const photo = tri.pool[tri.index];
  if (!allPhotos.some((p) => p.id === photo.id)) {
    tri.index++;
    showTriPhoto();
    return;
  }
  if (triUrl) URL.revokeObjectURL(triUrl);
  triUrl = URL.createObjectURL(photo.blob);
  document.getElementById('tri-img').src = triUrl;
  const card = document.getElementById('tri-card');
  card.classList.remove('swipe-left', 'swipe-right');
  document.getElementById('tri-counter').textContent =
    `Photo ${tri.index + 1} / ${tri.pool.length} · ${tri.keepCount} gardées · ${tri.deleteCount} supprimées`;
  document.getElementById('tri-bar').style.width = (tri.index / tri.pool.length) * 100 + '%';
  renderTagsChips(photo, 'tri-tags', false);
  document.getElementById('tri-tag-input').value = '';
  const next = tri.pool[tri.index + 1];
  if (next && !thumbUrls.has('blob-' + next.id)) {
    thumbUrls.set('blob-' + next.id, URL.createObjectURL(next.blob));
    const pre = new Image();
    pre.src = thumbUrls.get('blob-' + next.id);
  }
}

async function triDeleteCurrent() {
  const photo = tri.pool[tri.index];
  await deletePhoto(photo.id);
  await habitInc('action:delete');
  tri.deleteCount++;
  tri.index++;
  showTriPhoto();
}

function triKeepCurrent() {
  habitInc('action:keep');
  tri.keepCount++;
  tri.index++;
  showTriPhoto();
}

async function triTagValue(value) {
  const photo = tri.pool[tri.index];
  if (!photo) return;
  if (!photo.tags.includes(value)) photo.tags.push(value);
  await idbPut('photos', photo);
  await recordTagUse(value);
  tri.keepCount++;
  tri.index++;
  showTriPhoto();
}

async function triTagCurrent() {
  const input = document.getElementById('tri-tag-input');
  const value = input.value.trim().toLowerCase();
  if (!value) { triKeepCurrent(); return; }
  input.value = '';
  await triTagValue(value);
}

/* ---------- rangement intelligent ---------- */

function hamming(a, b) {
  let d = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) d++;
  }
  return d;
}

async function autoSort() {
  const progress = document.getElementById('import-progress');
  const targets = allPhotos.filter((p) => p.tags.length === 0);
  const needAnalysis = allPhotos.filter((p) => !p.hash);
  if (targets.length === 0) {
    alert('Toutes vos photos ont déjà des mots-clés. Rien à classer !');
    return;
  }
  if (!confirm(`Rangement intelligent de ${targets.length} photo(s) non triée(s) :\n\n• détecte les doublons et rafales (garde la meilleure)\n• détecte les photos floues\n• classe captures d'écran → « capture », sombres → « nuit »\n\nVos photos déjà triées ne sont jamais touchées.`)) return;

  progress.hidden = false;
  const pool = allPhotos.filter((p) => !p.tags.includes('doublon'));

  for (let i = 0; i < needAnalysis.length; i++) {
    progress.textContent = `Analyse ${i + 1}/${needAnalysis.length}…`;
    const p = needAnalysis[i];
    if (!p.hash) {
      const a = await analyzeThumb(p.thumb);
      p.hash = a.hash;
      p.sharp = a.sharp;
    }
    if (typeof p.bright !== 'number') {
      p.bright = await brightFromBlob(p.thumb);
    }
    await idbPut('photos', p);
  }

  progress.textContent = 'Détection des doublons…';
  const groups = [];
  const assigned = new Set();
  const candidates = pool.filter((p) => p.hash);
  for (let i = 0; i < candidates.length; i++) {
    if (assigned.has(candidates[i].id)) continue;
    const group = [candidates[i]];
    assigned.add(candidates[i].id);
    for (let j = i + 1; j < candidates.length; j++) {
      if (assigned.has(candidates[j].id)) continue;
      if (hamming(candidates[i].hash, candidates[j].hash) <= DUP_HAMMING) {
        group.push(candidates[j]);
        assigned.add(candidates[j].id);
      }
    }
    if (group.length > 1) groups.push(group);
  }

  let dups = 0, blurs = 0, captures = 0, nuits = 0;
  progress.textContent = 'Classement…';
  for (const group of groups) {
    group.sort((a, b) => {
      const ua = a.tags.length > 0 ? 1 : 0;
      const ub = b.tags.length > 0 ? 1 : 0;
      if (ua !== ub) return ub - ua;
      const sa = typeof a.sharp === 'number' ? a.sharp : 0;
      const sb = typeof b.sharp === 'number' ? b.sharp : 0;
      if (sa !== sb) return sb - sa;
      return (b.width * b.height) - (a.width * a.height);
    });
    for (let k = 1; k < group.length; k++) {
      const p = group[k];
      if (p.tags.length > 0) continue;
      p.tags.push('doublon');
      dups++;
      await idbPut('photos', p);
    }
  }

  for (const p of targets) {
    if (p.tags.includes('doublon')) continue;
    if (p.type === 'screenshot' && !p.tags.includes('capture')) {
      p.tags.push('capture');
      captures++;
      await idbPut('photos', p);
      continue;
    }
    if (typeof p.bright === 'number' && p.bright < NIGHT_BRIGHT && !p.tags.includes('nuit')) {
      p.tags.push('nuit');
      nuits++;
      await idbPut('photos', p);
      continue;
    }
    if (p.type !== 'screenshot' && typeof p.sharp === 'number' && p.sharp < BLUR_THRESHOLD && !p.tags.includes('flou')) {
      p.tags.push('flou');
      blurs++;
      await idbPut('photos', p);
    }
  }
  progress.hidden = true;

  const dupGroups = groups.length;
  alert(`Rangement intelligent terminé !\n\n• ${dupGroups} groupe(s) de doublons détecté(s) → ${dups} photo(s) marquée(s) « doublon »\n• ${blurs} photo(s) floue(s)\n• ${captures} capture(s) d'écran classée(s)\n• ${nuits} photo(s) de nuit classée(s)\n\nOuvrez la Galerie : les dossiers « 👯 Doublons » et « 💤 Floues » vous permettent de tout supprimer d'un coup avec Sélectionner.`);
  lotChips();
  renderFolders();
  renderGalerie();
}

/* ---------- mode récit (diaporama cinéma) ---------- */

const story = { active: false, list: [], index: 0, timer: null, url: null };

function startStory() {
  const list = lastList.length ? lastList : allPhotos;
  if (!list.length) {
    alert('Importez des photos d\'abord — puis le récit se lance tout seul !');
    return;
  }
  story.list = list;
  story.index = 0;
  story.active = true;
  document.getElementById('story').hidden = false;
  showStoryPhoto();
  story.timer = setInterval(() => {
    story.index++;
    if (story.index >= story.list.length) story.index = 0;
    showStoryPhoto();
  }, 3000);
}

function showStoryPhoto() {
  const photo = story.list[story.index];
  if (!photo) { stopStory(); return; }
  if (story.url) URL.revokeObjectURL(story.url);
  story.url = URL.createObjectURL(photo.blob);
  const img = document.getElementById('story-img');
  img.classList.remove('kenburns');
  void img.offsetWidth;
  img.src = story.url;
  img.classList.add('kenburns');
  document.getElementById('story-date').textContent =
    formatDate(photo.dateTaken) + (photo.tags.length ? ' · ' + photo.tags.join(' · ') : '');
}

function stopStory() {
  story.active = false;
  if (story.timer) { clearInterval(story.timer); story.timer = null; }
  if (story.url) { URL.revokeObjectURL(story.url); story.url = null; }
  document.getElementById('story').hidden = true;
}

/* ---------- anneau de rangement ---------- */

function renderScore() {
  const wrap = document.getElementById('score-wrap');
  if (!allPhotos.length) { wrap.hidden = true; return; }
  wrap.hidden = false;
  const tagged = allPhotos.filter((p) => p.tags.length > 0).length;
  const dups = allPhotos.filter((p) => p.tags.includes('doublon')).length;
  const pct = Math.round((tagged / allPhotos.length) * 100);
  const ring = document.getElementById('score-ring');
  ring.style.background = `conic-gradient(var(--accent) ${pct * 3.6}deg, var(--bg-3) 0deg)`;
  document.getElementById('score-num').textContent = pct + '%';
  document.getElementById('score-title').textContent =
    pct === 100 ? '🏆 Bibliothèque parfaitement rangée !' :
    pct >= 75 ? '🌟 Presque tout est rangé' :
    pct >= 40 ? '📚 Ça se structure bien' : '📦 Grande bibliothèque à ranger';
  let text = `${tagged} photo(s) classée(s) sur ${allPhotos.length}.`;
  if (dups) text += ` ${dups} doublon(s) attendent dans le dossier 👯.`;
  text += ' Le ⚡ Rangement intelligent fait le gros du travail.';
  document.getElementById('score-text').textContent = text;
}

/* ---------- suppression ---------- */

async function deletePhoto(id) {
  const photo = allPhotos.find((p) => p.id === id);
  if (!photo) return;
  await idbDelete('photos', id);
  allPhotos = allPhotos.filter((p) => p.id !== id);
  selected.delete(id);
  const u = thumbUrls.get(id);
  if (u) {
    URL.revokeObjectURL(u);
    thumbUrls.delete(id);
  }
  if (lbPhotoId === id) closeLightbox();
  renderFolders();
  renderGalerie();
}

/* ---------- statistiques ---------- */

/* ---------- analyse ---------- */

const DAYS_FR = ['Dimanche', 'Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi'];

function vividScore(p) {
  const gray = ['noir', 'blanc', 'gris', 'marron'];
  const color = p.colors.filter((c) => !gray.includes(c)).length;
  return color * 0.5 + (typeof p.bright === 'number' ? p.bright : 0);
}

function weatherOf(p) {
  if (typeof p.bright === 'number' && p.bright < NIGHT_BRIGHT) return 'nuit';
  if (p.colors.includes('bleu') || p.colors.includes('turquoise')) return 'degage';
  if (typeof p.bright === 'number' && p.bright > 0.55
      && p.colors.some((c) => ['vert', 'jaune', 'rouge', 'orange'].includes(c))) return 'degage';
  return 'couvert';
}

function pct(n, total) {
  return total ? Math.round((n / total) * 100) : 0;
}

function renderDays(analysis) {
  const box = document.getElementById('stats-days');
  const days = DAYS_FR.map((name, i) => {
    const a = analysis[i] || { n: 0, bright: 0, vivid: 0 };
    const score = a.n * (0.5 + a.bright + a.vivid * 0.3);
    return { name, ...a, score };
  });
  const max = Math.max(1, ...days.map((d) => d.score));
  const winner = days.reduce((best, d) => (d.score > best.score ? d : best), days[0]);
  box.innerHTML = days.map((d) =>
    `<div class="bar-row${d.name === winner.name && winner.score > 0 ? ' winner' : ''}">` +
    `<span class="bar-year">${d.name.slice(0, 3)}</span>` +
    `<div class="bar-track"><div class="bar-fill" style="width:${(d.score / max) * 100}%"></div></div>` +
    `<span class="bar-num">${d.n}</span></div>`
  ).join('');
  const verdict = document.getElementById('stats-day-verdict');
  if (winner.score > 0) {
    const share = pct(winner.n, analysis.reduce((s, a) => s + a.n, 0));
    const light = winner.bright > 0.55 ? 'une très belle lumière' : winner.bright > 0.4 ? 'une lumière correcte' : 'une lumière douce';
    verdict.textContent = `🏆 ${winner.name} est votre meilleur jour probable : ${share} % de vos photos y sont prises, avec ${light} et des couleurs vivantes.`;
  } else {
    verdict.textContent = 'Importez quelques photos pour découvrir votre meilleur jour.';
  }
}

function renderHours(analysis) {
  const box = document.getElementById('stats-hours');
  const hours = analysis.map((h) => h || { n: 0, bright: 0, vivid: 0 });
  const maxN = Math.max(1, ...hours.map((h) => h.n));
  const winner = hours.reduce((best, h, i) => (h.n * (0.5 + h.bright + h.vivid * 0.3) > best.n * (0.5 + best.bright + best.vivid * 0.3) ? { ...h, i } : best), { ...hours[0], i: 0 });
  box.innerHTML = hours.map((h, i) =>
    `<div class="bar-row hour${i === winner.i && h.n > 0 ? ' winner' : ''}">` +
    `<span class="bar-year">${String(i).padStart(2, '0')}h</span>` +
    `<div class="bar-track"><div class="bar-fill" style="width:${(h.n / maxN) * 100}%"></div></div>` +
    `<span class="bar-num">${h.n}</span></div>`
  ).join('');
  const text = document.getElementById('stats-magic-text');
  if (winner.n > 0) {
    const moment = winner.i >= 17 && winner.i <= 20 ? 'la golden hour — la plus belle lumière du jour' : winner.i >= 6 && winner.i <= 9 ? 'le lever du soleil, tout en douceur' : winner.i >= 11 && winner.i <= 15 ? 'le plein jour' : 'la nuit';
    text.textContent = `🌅 Votre heure magique : ${winner.i} h — vos photos y sont les plus réussies. C'est souvent ${moment}.`;
  } else {
    text.textContent = 'Importez des photos pour trouver votre heure magique.';
  }
}

function renderWeather(analysis) {
  const box = document.getElementById('stats-weather');
  const rows = [];
  let bestSun = { n: 0, i: -1 };
  for (let m = 0; m < 12; m++) {
    const a = analysis[m];
    if (!a || a.total < 5) continue;
    if (a.degage > bestSun.n) bestSun = { n: a.degage, i: m };
    rows.push(
      `<div class="wx-row"><span class="wx-month">${MONTHS_FR[m].slice(0, 4)}</span>` +
      `<div class="wx"><span class="wx-sun">☀️ ${pct(a.degage, a.total)} %</span>` +
      `<span class="wx-cloud">🌥 ${pct(a.couvert, a.total)} %</span>` +
      `<span class="wx-night">🌙 ${pct(a.nuit, a.total)} %</span></div></div>`
    );
  }
  box.innerHTML = rows.join('') || '<p class="muted small">Importez des photos pour reconstituer votre météo.</p>';
  const verdict = document.getElementById('stats-weather-verdict');
  if (bestSun.i >= 0) {
    verdict.textContent = `☀️ D'après le décor de vos photos, votre mois le plus dégagé est ${MONTHS_FR[bestSun.i]} — c'est probablement là que la météo vous sourit le plus.`;
  } else {
    verdict.textContent = '';
  }
}

async function renderStats() {
  const total = allPhotos.length;
  const realPhotos = allPhotos.filter((p) => p.type !== 'screenshot');
  const screenshots = allPhotos.filter((p) => p.type === 'screenshot').length;
  const tagged = allPhotos.filter((p) => p.tags.length > 0).length;
  const dups = allPhotos.filter((p) => p.tags.includes('doublon')).length;
  const cards = document.getElementById('stats-cards');
  cards.innerHTML = '';
  const data = [
    [total, 'photos'],
    [tagged, 'classées'],
    [dups, 'doublons à supprimer'],
    [screenshots, 'captures d\'écran'],
  ];
  for (const [num, label] of data) {
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `<div class="card-num">${num}</div><div class="card-label">${label}</div>`;
    cards.appendChild(card);
  }

  const byDay = Array.from({ length: 7 }, () => ({ n: 0, brightSum: 0, vividSum: 0 }));
  const byHour = Array.from({ length: 24 }, () => ({ n: 0, brightSum: 0, vividSum: 0 }));
  const byMonth = Array.from({ length: 12 }, () => ({ total: 0, degage: 0, couvert: 0, nuit: 0 }));
  const byYear = {};

  for (const p of realPhotos) {
    const d = new Date(p.dateTaken);
    const bright = typeof p.bright === 'number' ? p.bright : 0;
    const vivid = vividScore(p);
    const day = byDay[d.getDay()];
    day.n++; day.brightSum += bright; day.vividSum += vivid;
    const hour = byHour[d.getHours()];
    hour.n++; hour.brightSum += bright; hour.vividSum += vivid;
    const w = weatherOf(p);
    const month = byMonth[d.getMonth()];
    month.total++;
    month[w]++;
    const y = d.getFullYear();
    byYear[y] = (byYear[y] || 0) + 1;
  }
  byDay.forEach((a) => { if (a.n) { a.bright = a.brightSum / a.n; a.vivid = a.vividSum / a.n; } });
  byHour.forEach((a) => { if (a.n) { a.bright = a.brightSum / a.n; a.vivid = a.vividSum / a.n; } });

  renderDays(byDay);
  renderHours(byHour);
  renderWeather(byMonth);

  const years = Object.keys(byYear).sort();
  const max = Math.max(1, ...Object.values(byYear));
  const bars = document.getElementById('stats-years');
  bars.innerHTML = years.map((y) =>
    `<div class="bar-row"><span class="bar-year">${y}</span><div class="bar-track"><div class="bar-fill" style="width:${(byYear[y] / max) * 100}%"></div></div><span class="bar-num">${byYear[y]}</span></div>`
  ).join('') || '<p class="muted">Aucune donnée.</p>';

  if (navigator.storage && navigator.storage.estimate) {
    const est = await navigator.storage.estimate();
    const mb = (est.usage / (1024 * 1024)).toFixed(1);
    const quotaGb = (est.quota / (1024 * 1024 * 1024)).toFixed(1);
    document.getElementById('stats-storage').textContent = `${mb} Mo utilisés sur environ ${quotaGb} Go disponibles sur cet appareil.`;
  } else {
    document.getElementById('stats-storage').textContent = 'Estimation non disponible sur ce navigateur.';
  }
}

/* ---------- initialisation ---------- */

function switchTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + name));
  if (name === 'stats') renderStats();
  if (name === 'reglages') renderSettings();
  if (name === 'galerie') {
    if (selecting) setSelecting(false);
    renderFolders();
    renderGalerie();
    hintOnce('apui-long', '👆 Astuce : appui long sur une photo pour en sélectionner plusieurs !');
  }
  if (name === 'tri') {
    lotChips();
    renderScore();
    habitTopTags(6).then((t) => { learnedTagsCache = t; });
    habitSummary().then((line) => {
      document.getElementById('tri-habit').textContent = line;
    });
    hintOnce('tri-geste', '✋ Dans le tri : balayez à droite = garder, à gauche = poubelle.');
  }
}

async function refreshAll() {
  allPhotos = await idbAll('photos');
  renderFolders();
  renderMemories();
  lotChips();
  renderGalerie();
}

function setup() {
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));

  const search = document.getElementById('search');
  const clearBtn = document.getElementById('search-clear');
  let searchTimer = null;
  search.addEventListener('input', () => {
    clearBtn.hidden = search.value.length === 0;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => renderGalerie(), 140);
  });
  clearBtn.addEventListener('click', () => {
    search.value = '';
    clearBtn.hidden = true;
    renderGalerie();
  });

  const fileInput = document.getElementById('file-input');
  document.getElementById('btn-import').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    if (!fileInput.files.length) return;
    await importFiles(fileInput.files);
    fileInput.value = '';
    await refreshAll();
  });

  document.getElementById('btn-select').addEventListener('click', () => setSelecting(true));
  document.getElementById('btn-story').addEventListener('click', startStory);
  document.getElementById('story-stop').addEventListener('click', stopStory);
  document.getElementById('story').addEventListener('click', (e) => {
    if (e.target.id === 'story') stopStory();
  });
  document.getElementById('sel-cancel').addEventListener('click', () => setSelecting(false));
  document.getElementById('sel-all').addEventListener('click', selAll);
  document.getElementById('sel-delete').addEventListener('click', selDelete);
  document.getElementById('sel-tag').addEventListener('click', selTag);

  document.getElementById('lb-close').addEventListener('click', closeLightbox);
  document.getElementById('lb-tag-btn').addEventListener('click', async () => {
    const input = document.getElementById('lb-tag-input');
    const value = input.value.trim().toLowerCase();
    const photo = allPhotos.find((p) => p.id === lbPhotoId);
    if (photo && value && !photo.tags.includes(value)) {
      photo.tags.push(value);
      await idbPut('photos', photo);
      await recordTagUse(value);
      input.value = '';
      renderTagsChips(photo, 'lb-tags', true);
      renderFolders();
      renderGalerie();
    }
  });
  document.getElementById('lb-delete').addEventListener('click', async () => {
    if (confirm('Supprimer cette copie de l\'application ? (l\'originale reste dans votre galerie Android)')) {
      await deletePhoto(lbPhotoId);
    }
  });
  document.getElementById('lb-share').addEventListener('click', sharePhoto);

  document.getElementById('set-cat-add').addEventListener('click', () => {
    const input = document.getElementById('set-cat-input');
    const value = input.value.trim().toLowerCase();
    if (value && !settings.categories.includes(value)) {
      settings.categories.push(value);
      saveSettings();
      renderSettings();
    }
    input.value = '';
  });
  document.getElementById('set-cat-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') document.getElementById('set-cat-add').click();
  });
  document.querySelectorAll('#set-sizes .chip').forEach((el) => {
    el.addEventListener('click', () => {
      settings.thumbSize = el.dataset.size;
      saveSettings();
      applySettings();
      renderSettings();
    });
  });
  document.getElementById('set-export').addEventListener('click', exportData);
  document.getElementById('set-import').addEventListener('click', () => document.getElementById('set-import-file').click());
  document.getElementById('set-import-file').addEventListener('change', async (e) => {
    if (e.target.files.length) await importData(e.target.files[0]);
    e.target.value = '';
  });
  document.getElementById('set-reset').addEventListener('click', async () => {
    if (confirm('Oublier tout ce que l\'app a appris de vos habitudes ?')) {
      await idbClear('habits');
      alert('C\'est oublié ! L\'app réapprendra à partir de zéro.');
      habitSummary().then((line) => { document.getElementById('tri-habit').textContent = line; });
    }
  });
  document.getElementById('set-wipe').addEventListener('click', async () => {
    if (!confirm('Tout effacer : les copies de photos ET vos tags ? Vos originales restent dans la galerie Android.')) return;
    if (!confirm('Dernière confirmation : tout effacer de l\'application ?')) return;
    await idbClear('photos');
    await idbClear('habits');
    allPhotos = [];
    thumbUrls.clear();
    alert('Tout est effacé. À vous de rejouer !');
    refreshAll();
  });

  document.getElementById('btn-auto').addEventListener('click', autoSort);
  document.getElementById('tri-stop').addEventListener('click', endTri);
  document.getElementById('tri-keep').addEventListener('click', triKeepCurrent);
  document.getElementById('tri-delete').addEventListener('click', triDeleteCurrent);
  document.getElementById('tri-tag-add-btn').addEventListener('click', triTagCurrent);
  document.getElementById('pack-keep').addEventListener('click', packKeepAll);
  document.getElementById('pack-delete').addEventListener('click', packDeleteAll);
  document.getElementById('pack-single').addEventListener('click', packSingle);
  document.getElementById('tri-tag-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') triTagCurrent();
  });

  const card = document.getElementById('tri-card');
  let touchX = null;
  card.addEventListener('touchstart', (e) => { touchX = e.touches[0].clientX; }, { passive: true });
  card.addEventListener('touchend', (e) => {
    if (touchX === null) return;
    const dx = e.changedTouches[0].clientX - touchX;
    touchX = null;
    if (dx > 60) triKeepCurrent();
    else if (dx < -60) triDeleteCurrent();
  }, { passive: true });

  const grid = document.getElementById('grid');
  grid.addEventListener('contextmenu', (e) => e.preventDefault());

  gridSentinel = document.getElementById('grid-sentinel');
  if ('IntersectionObserver' in window && gridSentinel) {
    const io = new IntersectionObserver((entries) => {
      if (entries[0].isIntersecting) appendNextPage();
    }, { rootMargin: '600px' });
    io.observe(gridSentinel);
  } else {
    window.addEventListener('scroll', () => {
      if (window.innerHeight + window.scrollY >= document.body.offsetHeight - 800) appendNextPage();
    }, { passive: true });
  }

  document.getElementById('fab-help').addEventListener('click', showHelp);
  document.getElementById('help-close').addEventListener('click', hideHelp);
  document.getElementById('toast-ok').addEventListener('click', () => {
    document.getElementById('toast').hidden = true;
  });

  if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
}

async function main() {
  loadSettings();
  db = await openDb();
  applySettings();
  setup();
  await refreshAll();
}

main();
