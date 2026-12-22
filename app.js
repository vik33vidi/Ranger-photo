'use strict';

/* PhotoRanger — 100 % local. Aucun appel réseau dans ce fichier. */

const DB_NAME = 'photo-ranger';
const DB_VERSION = 1;
const THUMB_MAX = 400;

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
let currentQueryFilters = null;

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
  for (let i = 0; i < data.length; i += 4) {
    const name = classifyPixel(data[i], data[i + 1], data[i + 2]);
    counts[name] = (counts[name] || 0) + 1;
  }
  const total = size * size;
  return Object.entries(counts)
    .filter(([, n]) => n / total > 0.12)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([name]) => name);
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
  for (let i = 0; i < files.length; i++) {
    progress.textContent = `Import ${i + 1}/${files.length}…`;
    const file = files[i];
    if (!/^image\//.test(file.type)) { skipped++; continue; }
    try {
      const buffer = await file.arrayBuffer();
      const dateTaken = parseExifDate(buffer);
      const bitmap = await createImageBitmap(new Blob([buffer], { type: file.type }));
      const thumb = await makeThumb(bitmap);
      const colors = await extractColors(bitmap);
      const photo = {
        id: uuid(),
        name: file.name,
        type: isScreenshot(file.name, !!dateTaken) ? 'screenshot' : 'photo',
        dateTaken: dateTaken || file.lastModified || Date.now(),
        dateKnown: !!dateTaken,
        width: bitmap.width,
        height: bitmap.height,
        colors,
        tags: [],
        blob: file,
        thumb,
        addedAt: Date.now(),
      };
      bitmap.close && bitmap.close();
      await idbPut('photos', photo);
      imported++;
    } catch (e) {
      skipped++;
    }
  }
  progress.hidden = true;
  return { imported, skipped };
}

/* ---------- recherche naturelle ---------- */

function parseQuery(raw) {
  let q = normalize(raw || '');
  const f = { years: new Set(), months: new Set(), range: null, colors: [], orientation: null, type: null, tags: [] };

  const years = [...q.matchAll(/\b(19\d{2}|20[0-3]\d)\b/g)].map((m) => +m[1]);
  years.forEach((y) => f.years.add(y));

  for (let i = 0; i < 12; i++) {
    if (new RegExp('\\b' + MONTHS_FR[i] + '\\b').test(q)) {
      f.months.add(i);
      q = q.replace(new RegExp('\\b' + MONTHS_FR[i] + '\\b'), ' ');
    }
  }
  for (const season in SEASONS) {
    const seasonRe = new RegExp('\\b' + season + '\\b');
    if (seasonRe.test(q)) {
      SEASONS[season].forEach((m) => f.months.add(m));
      q = q.replace(new RegExp(seasonRe.source, 'g'), ' ');
    }
  }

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

  const colorNames = Object.keys(COLOR_RANGES).concat(['noir', 'blanc', 'gris', 'marron']);
  for (const name of colorNames) {
    const colorRe = new RegExp('\\b' + name + 's?\\b');
    if (colorRe.test(q)) {
      f.colors.push(name);
      q = q.replace(new RegExp(colorRe.source, 'g'), ' ');
    }
  }

  if (/\bportrait\b|\bvertical/.test(q)) { f.orientation = 'portrait'; q = q.replace(/\bportrait\b/, ' ').replace(/\bvertical/, ' '); }
  if (/\bhorizontal/.test(q)) { f.orientation = 'landscape'; q = q.replace(/\bhorizontal/, ' '); }
  if (/captures? d ?['’"]?e?cran|screenshot/.test(q)) { f.type = 'screenshot'; q = q.replace(/captures? d ?['’"]?e?cran/g, ' ').replace(/screenshot/g, ' '); }

  f.tags = q.split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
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
      const hit = tags.some((tag) => tag.includes(t)) || name.includes(t) || (photo.type === 'screenshot' && /ecran|capture/.test(t));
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
  return parts;
}

/* ---------- rendu ---------- */

function renderGalerie() {
  const grid = document.getElementById('grid');
  const emptyMsg = document.getElementById('galerie-empty');
  const chipsBox = document.getElementById('search-chips');
  const raw = document.getElementById('search').value;

  currentQueryFilters = parseQuery(raw);
  const hasQuery = raw.trim().length > 0;
  let list = allPhotos.slice();

  if (hasQuery) {
    list = list.filter((p) => photoMatches(p, currentQueryFilters));
    const parts = describeFilters(currentQueryFilters);
    chipsBox.hidden = parts.length === 0;
    chipsBox.innerHTML = parts.map((t) => `<span class="chip accent">${t}</span>`).join('')
      + `<span class="chip">${list.length} résultat${list.length > 1 ? 's' : ''}</span>`;
  } else {
    chipsBox.hidden = true;
  }

  list.sort((a, b) => b.dateTaken - a.dateTaken);
  grid.innerHTML = '';
  emptyMsg.hidden = allPhotos.length > 0 || hasQuery;

  const frag = document.createDocumentFragment();
  for (const photo of list) {
    const cell = document.createElement('div');
    cell.className = 'cell';
    const img = document.createElement('img');
    img.src = URL.createObjectURL(photo.thumb);
    img.alt = photo.name;
    img.loading = 'lazy';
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
    cell.addEventListener('click', () => openLightbox(photo.id));
    frag.appendChild(cell);
  }
  grid.appendChild(frag);
  if (hasQuery && list.length === 0 && allPhotos.length > 0) {
    emptyMsg.hidden = false;
    emptyMsg.textContent = 'Aucune photo ne correspond. Essayez des mots plus simples : une couleur, un mois, un mot-clé.';
  } else if (!hasQuery) {
    emptyMsg.textContent = allPhotos.length === 0
      ? 'Aucune photo pour l\'instant. Touchez « Importer des photos » : elles restent sur votre téléphone, dans cette application.'
      : '';
    emptyMsg.hidden = allPhotos.length > 0;
  }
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
        renderGalerie();
      });
      chip.appendChild(x);
    }
    box.appendChild(chip);
  }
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

/* ---------- session de tri ---------- */

const tri = { active: false, pool: [], index: 0, keepCount: 0, deleteCount: 0 };

function startTri() {
  tri.pool = allPhotos.filter((p) => p.tags.length === 0).sort((a, b) => a.dateTaken - b.dateTaken);
  tri.index = 0;
  tri.keepCount = 0;
  tri.deleteCount = 0;
  if (tri.pool.length === 0) {
    alert('Toutes vos photos ont déjà des mots-clés. Rien à trier !');
    return;
  }
  tri.active = true;
  document.getElementById('tri-start').hidden = true;
  document.getElementById('tri-session').hidden = false;
  showTriPhoto();
}

function endTri() {
  tri.active = false;
  document.getElementById('tri-start').hidden = false;
  document.getElementById('tri-session').hidden = true;
  renderGalerie();
}

function showTriPhoto() {
  if (tri.index >= tri.pool.length) {
    alert(`Session terminée : ${tri.keepCount} gardées, ${tri.deleteCount} supprimées.`);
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
  const img = document.getElementById('tri-img');
  img.src = triUrl;
  const card = document.getElementById('tri-card');
  card.classList.remove('swipe-left', 'swipe-right');
  document.getElementById('tri-counter').textContent =
    `Photo ${tri.index + 1} / ${tri.pool.length} · ${tri.keepCount} gardées · ${tri.deleteCount} supprimées`;
  document.getElementById('tri-bar').style.width = (tri.index / tri.pool.length) * 100 + '%';
  renderTagsChips(photo, 'tri-tags', false);
  document.getElementById('tri-tag-input').value = '';
  document.getElementById('tri-date') && (document.getElementById('tri-date').textContent = formatDate(photo.dateTaken));
}

let triUrl = null;

async function triDeleteCurrent() {
  const photo = tri.pool[tri.index];
  await deletePhoto(photo.id);
  tri.deleteCount++;
  tri.index++;
  showTriPhoto();
}

function triKeepCurrent() {
  tri.keepCount++;
  tri.index++;
  showTriPhoto();
}

async function triTagCurrent() {
  const input = document.getElementById('tri-tag-input');
  const value = input.value.trim().toLowerCase();
  if (!value) { triKeepCurrent(); return; }
  const photo = tri.pool[tri.index];
  if (!photo.tags.includes(value)) photo.tags.push(value);
  await idbPut('photos', photo);
  tri.keepCount++;
  tri.index++;
  showTriPhoto();
}

/* ---------- suppression ---------- */

async function deletePhoto(id) {
  const photo = allPhotos.find((p) => p.id === id);
  if (!photo) return;
  await idbDelete('photos', id);
  allPhotos = allPhotos.filter((p) => p.id !== id);
  if (lbPhotoId === id) closeLightbox();
  renderGalerie();
}

/* ---------- statistiques ---------- */

async function renderStats() {
  const total = allPhotos.length;
  const screenshots = allPhotos.filter((p) => p.type === 'screenshot').length;
  const tagged = allPhotos.filter((p) => p.tags.length > 0).length;
  const cards = document.getElementById('stats-cards');
  cards.innerHTML = '';
  const data = [
    [total, 'photos'],
    [tagged, 'avec mots-clés'],
    [screenshots, 'captures d\'écran'],
  ];
  for (const [num, label] of data) {
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `<div class="card-num">${num}</div><div class="card-label">${label}</div>`;
    cards.appendChild(card);
  }

  const byYear = {};
  for (const p of allPhotos) {
    const y = new Date(p.dateTaken).getFullYear();
    byYear[y] = (byYear[y] || 0) + 1;
  }
  const years = Object.keys(byYear).sort();
  const max = Math.max(1, ...Object.values(byYear));
  const bars = document.getElementById('stats-years');
  bars.innerHTML = years.map((y) =>
    `<div class="bar-row"><span class="bar-year">${y}</span><div class="bar-track"><div class="bar-fill" style="width:${(byYear[y] / max) * 100}%"></div></div><span class="bar-num">${byYear[y]}</span></div>`
  ).join('') || '<p class="muted">Aucune donnée.</p>';

  if (navigator.storage && navigator.storage.estimate) {
    const est = await navigator.storage.estimate();
    const mb = (est.usage / (1024 * 1024)).toFixed(1);
    const quotaMb = (est.quota / (1024 * 1024 * 1024)).toFixed(1);
    document.getElementById('stats-storage').textContent = `${mb} Mo utilisés sur environ ${quotaMb} Go disponibles sur cet appareil.`;
  } else {
    document.getElementById('stats-storage').textContent = 'Estimation non disponible sur ce navigateur.';
  }
}

/* ---------- initialisation ---------- */

function switchTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + name));
  if (name === 'stats') renderStats();
  if (name === 'galerie') renderGalerie();
}

async function refreshAll() {
  allPhotos = await idbAll('photos');
  renderGalerie();
}

function setup() {
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));

  const search = document.getElementById('search');
  const clearBtn = document.getElementById('search-clear');
  search.addEventListener('input', () => {
    clearBtn.hidden = search.value.length === 0;
    renderGalerie();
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

  document.getElementById('lb-close').addEventListener('click', closeLightbox);
  document.getElementById('lb-tag-btn').addEventListener('click', async () => {
    const input = document.getElementById('lb-tag-input');
    const value = input.value.trim().toLowerCase();
    const photo = allPhotos.find((p) => p.id === lbPhotoId);
    if (photo && value && !photo.tags.includes(value)) {
      photo.tags.push(value);
      await idbPut('photos', photo);
      input.value = '';
      renderTagsChips(photo, 'lb-tags', true);
      renderGalerie();
    }
  });
  document.getElementById('lb-delete').addEventListener('click', async () => {
    if (confirm('Supprimer cette copie de l\'application ? (l\'originale reste dans votre galerie Android)')) {
      await deletePhoto(lbPhotoId);
    }
  });

  document.getElementById('btn-tri-start').addEventListener('click', startTri);
  document.getElementById('tri-stop').addEventListener('click', endTri);
  document.getElementById('tri-keep').addEventListener('click', triKeepCurrent);
  document.getElementById('tri-delete').addEventListener('click', triDeleteCurrent);
  document.getElementById('tri-tag-add-btn').addEventListener('click', triTagCurrent);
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

  if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
}

async function main() {
  db = await openDb();
  setup();
  await refreshAll();
}

main();
