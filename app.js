const $ = id => document.getElementById(id);
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

const S = Object.assign({theme:'dark', color:'#1ed760', len:17, vol:80, fade:true, loop:true, shuffle:false, hot:true, hotFull:false, mode:'snip'}, load('set', {}));
let tracks = load('tracks', []), cache = load('cache', {}), cur = -1;
let local = [], token = 0, engine = 'audio', start = 0, fails = 0, history = [];
const audio = new Audio();
let sp = null, spApi = null, spDone = true;

/* ---------- чтение плейлиста ---------- */
function parseCSV(text) {
  const first = text.split('\n')[0];
  const sep = first.split(';').length > first.split(',').length ? ';' : ',';
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i+1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
function readList(name, text) {
  text = text.replace(/^﻿/, '');
  if (/\.csv$/i.test(name)) {
    const rows = parseCSV(text);
    const head = (rows.shift() || []).map(h => h.trim().toLowerCase());
    const col = re => head.findIndex(h => re.test(h));
    const t = col(/^(track ?name|title|song|name|название.*)$/);
    const a = col(/^(artist.*|исполнитель.*)$/);
    const u = col(/uri|url|spotify.*id/);
    if (t < 0) return [];
    return rows.filter(r => r[t]).map(r => {
      const id = (r[u] || '').match(/(?:track[:\/]|^)([A-Za-z0-9]{22})/);
      return {title: r[t].trim(), artist: (r[a] || '').trim(), uri: id ? 'spotify:track:' + id[1] : ''};
    });
  }
  return text.split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => {
    const p = l.split(/\s+[-–—]\s+/);
    return p.length > 1 ? {artist: p[0], title: p.slice(1).join(' - '), uri: ''} : {artist: '', title: l, uri: ''};
  });
}
async function openList(file) {
  const list = readList(file.name, await file.text());
  if (!list.length) return alert('Не нашёл треков. Нужен CSV со столбцом «Track Name» или TXT.');
  stop(); tracks = list; cur = -1; history = []; save('tracks', tracks); render(); show();
}

/* ---------- свои файлы ---------- */
const norm = s => s.toLowerCase().replace(/\(.*?\)|\[.*?\]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function findLocal(t) {
  const title = ' ' + norm(t.title) + ' ';
  const artist = norm(t.artist.split(/[,;]/)[0]);
  if (title.trim().length < 2) return null;
  const hits = local.filter(f => (' ' + f.key + ' ').includes(title));
  return (hits.find(f => f.key.includes(artist)) || (hits.length === 1 && hits[0]) || null)?.file || null;
}
function addFiles(files) {
  files = [...files].filter(f => f.type.startsWith('audio') || /\.(mp3|m4a|flac|wav|ogg|aac)$/i.test(f.name));
  local.push(...files.map(file => ({file, key: norm(file.name.replace(/\.[^.]+$/, ''))})));
  if (!tracks.length) {
    tracks = readList('x.txt', files.map(f => f.name.replace(/\.[^.]+$/, '')).join('\n'));
    save('tracks', tracks);
  }
  render();
}

/* ---------- поиск отрывков (iTunes, запасной Deezer) ---------- */
function jsonp(url) {
  return new Promise((ok, no) => {
    const name = 'cb' + Math.random().toString(36).slice(2), s = document.createElement('script');
    const end = () => { clearTimeout(timer); s.remove(); window[name] = () => {}; };
    const timer = setTimeout(() => { end(); no(); }, 7000);
    window[name] = d => { end(); ok(d); };
    s.onerror = () => { end(); no(); };
    s.src = url + '&callback=' + name;
    document.body.append(s);
  });
}
async function preview(t) {
  const key = t.artist + '|' + t.title;
  if (cache[key]) return cache[key];
  const q = encodeURIComponent((t.artist.split(/[,;]/)[0] + ' ' + t.title).trim());
  const same = n => { const a = norm(n), b = norm(t.title); return a.includes(b) || b.includes(a); };
  let res = null;
  try {
    const d = await jsonp(`https://itunes.apple.com/search?media=music&entity=song&limit=5&term=${q}`);
    const h = d.results.find(r => r.previewUrl && same(r.trackName));
    if (h) res = {url: h.previewUrl, cover: h.artworkUrl100.replace('100x100', '300x300')};
  } catch {}
  if (!res) try {
    const d = await jsonp(`https://api.deezer.com/search?q=${q}&limit=5&output=jsonp`);
    const h = d.data.find(r => r.preview && same(r.title));
    if (h) return {url: h.preview, cover: h.album.cover_medium}; // ссылки Deezer временные, не кешируем
  } catch {}
  if (res) { cache[key] = res; save('cache', cache); }
  return res;
}

/* ---------- интересный момент: самый громкий и энергичный кусок (обычно припев) ---------- */
const peaks = {};
async function bestStart(src, len) {
  const key = src + '|' + len;
  if (key in peaks) return peaks[key];
  const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const data = await (await fetch(src, {signal: ctrl.signal})).arrayBuffer();
    const buf = await new OfflineAudioContext(1, 1, 22050).decodeAudioData(data);
    const ch = buf.getChannelData(0), step = buf.sampleRate / 2 | 0, e = [];
    for (let i = 0; i + step <= ch.length; i += step) {
      let sum = 0;
      for (let j = i; j < i + step; j += 4) sum += ch[j] * ch[j];
      e.push(Math.sqrt(sum / (step / 4)));
    }
    const mean = (a, b) => { const p = e.slice(Math.max(0, a), b); return p.length ? p.reduce((x, y) => x + y, 0) / p.length : 0; };
    const w = len * 2, long = buf.duration > 60;
    let best = 0, top = -1;
    for (let i = long ? e.length * 0.1 | 0 : 0; i + w <= e.length; i++) {
      // громкость отрывка + бонус, если именно здесь музыка «взрывается»
      const score = mean(i, i + w) + 0.5 * Math.max(0, mean(i, i + 8) - mean(i - 8, i));
      if (score > top + 1e-4) { top = score; best = i; }
    }
    return peaks[key] = Math.max(0, best / 2 - 0.5);
  } catch {
    return null;
  } finally { clearTimeout(timer); }
}

/* ---------- воспроизведение ---------- */
window.onSpotifyIframeApiReady = api => spApi = api;
document.body.append(Object.assign(document.createElement('script'), {src: 'https://open.spotify.com/embed/iframe-api/v1', async: true}));
function playSpotify(uri) {
  engine = 'spotify'; spDone = false; $('spBox').hidden = false;
  if (sp) { sp.loadUri(uri); sp.play(); return; }
  if (playSpotify.creating) { playSpotify.next = uri; return; }
  playSpotify.creating = true;
  spApi.createController($('sp'), {uri, height: 152}, c => {
    sp = c;
    c.addListener('ready', () => engine === 'spotify' && c.play());
    c.addListener('playback_update', ({data: d}) => {
      if (engine !== 'spotify') return;
      progress(d.position / 1000, d.duration / 1000);
      if (!spDone && d.duration && d.position >= d.duration - 800) { spDone = true; next(1); }
    });
    if (playSpotify.next) c.loadUri(playSpotify.next);
  });
}
function stop() {
  token++; audio.pause(); audio.onloadedmetadata = null;
  if (sp) sp.pause();
  engine = 'audio'; spDone = true; $('spBox').hidden = true;
}
async function playAt(i) {
  if (!tracks[i]) return;
  stop(); const my = token, t = tracks[i];
  cur = i; show(); progress(0, 0); $('status').textContent = 'Ищу…';
  const file = findLocal(t);
  let src = null, note = '';
  if (file) {
    if (audio.src.startsWith('blob:')) URL.revokeObjectURL(audio.src);
    src = URL.createObjectURL(file); note = 'Ваш файл';
  } else if (S.mode === 'full' && t.uri && spApi) {
    $('status').textContent = 'Плеер Spotify (если не заиграл, нажмите ▶ в нём)';
    fails = 0; playSpotify(t.uri); return;
  } else {
    const p = await preview(t);
    if (my !== token) return;
    if (p) {
      src = p.url; $('cover').style.backgroundImage = `url("${p.cover}")`; $('cover').textContent = '';
      note = S.mode === 'full' ? 'Полной версии нет, играет отрывок' : 'Отрывок';
    }
  }
  if (!src) {
    $('status').textContent = 'Трек не найден, пропускаю';
    if (++fails < 8) setTimeout(() => my === token && next(1), 700);
    else $('status').textContent = 'Много треков не найдено. Проверьте интернет или подождите минуту.';
    return;
  }
  fails = 0; start = 0;
  let from = 0;
  if (S.mode === 'snip' ? S.hot : S.hotFull && file) {
    const found = await bestStart(src, S.len);
    if (my !== token) return;
    from = found;
  }
  $('status').textContent = note + (from ? ` · с момента ${fmt(from)}` : '');
  audio.src = src; audio.volume = S.vol / 100;
  audio.onloadedmetadata = () => {
    // если разобрать звук не получилось, начинаем примерно с трети трека
    const at = from ?? (audio.duration > 60 ? audio.duration * 0.3 : 0);
    if (at) audio.currentTime = start = at;
  };
  audio.play().catch(() => $('status').textContent = 'Нажмите ▶');
}
function next(dir) {
  if (!tracks.length) return;
  let i;
  if (dir < 0 && history.length) i = history.pop();
  else {
    if (cur >= 0 && dir > 0) history.push(cur);
    if (S.shuffle && tracks.length > 1) do i = Math.random() * tracks.length | 0; while (i === cur);
    else i = cur + dir;
    if (i >= tracks.length) { if (!S.loop) return stop(); i = 0; }
    if (i < 0) i = tracks.length - 1;
  }
  playAt(i);
}
const fmt = s => `${s / 60 | 0}:${String(s % 60 | 0).padStart(2, '0')}`;
function progress(pos, dur) {
  $('seek').value = dur ? pos / dur * 1000 : 0;
  $('time').textContent = `${fmt(pos)} / ${fmt(dur || 0)}`;
}
audio.ontimeupdate = () => {
  if (engine !== 'audio') return;
  if (S.mode === 'snip') {
    const passed = Math.max(0, audio.currentTime - start), left = S.len - passed;
    progress(passed, S.len);
    audio.volume = S.vol / 100 * (S.fade ? Math.max(0, Math.min(1, left / 1.5)) : 1);
    if (left <= 0) { audio.pause(); next(1); }
  } else progress(audio.currentTime, audio.duration);
};
audio.onended = () => next(1);

/* ---------- интерфейс ---------- */
function render() {
  const q = $('find').value.toLowerCase();
  $('tracks').replaceChildren(...tracks.map((t, i) => {
    if (!(t.title + ' ' + t.artist).toLowerCase().includes(q)) return null;
    const li = document.createElement('li'), s = document.createElement('small');
    li.textContent = `${i + 1}. ${t.title}${findLocal(t) ? ' 💾' : ''}`; s.textContent = t.artist; li.append(s);
    li.className = i === cur ? 'cur' : '';
    li.onclick = () => { if (cur >= 0) history.push(cur); fails = 0; playAt(i); };
    return li;
  }).filter(Boolean));
  $('info').textContent = `Треков: ${tracks.length}` + (local.length ? ` · своих файлов: ${local.length}` : '');
}
function show() {
  const t = tracks[cur];
  $('title').textContent = t ? t.title : tracks.length ? 'Нажмите ▶' : 'Плейлист пуст';
  $('artist').textContent = t ? t.artist : '';
  $('cover').style.backgroundImage = ''; $('cover').textContent = '♪';
  if (!t) $('status').textContent = '';
  render();
  document.querySelector('li.cur')?.scrollIntoView({block: 'nearest'});
}
function apply() {
  document.body.className = S.theme === 'light' ? 'light' : '';
  document.documentElement.style.setProperty('--a', S.color);
  for (const k of ['theme', 'color', 'len', 'vol']) $(k).value = S[k];
  for (const k of ['fade', 'loop', 'hot', 'hotFull']) $(k).checked = S[k];
  $('lenOut').textContent = S.len;
  audio.volume = S.vol / 100;
  document.querySelectorAll('[data-mode]').forEach(b => b.classList.toggle('on', b.dataset.mode === S.mode));
  $('shuffle').classList.toggle('on', S.shuffle);
  $('hint').textContent = S.mode === 'snip'
    ? `По ${S.len} секунд каждого трека, потом сразу следующий.`
    : 'Целиком: из ваших аудиофайлов или через Spotify (без Premium там только отрывки и есть реклама в самом Spotify).';
  save('set', S);
}
for (const k of ['theme', 'color', 'len', 'vol', 'fade', 'loop', 'hot', 'hotFull'])
  $(k).oninput = e => { const el = e.target; S[k] = el.type === 'checkbox' ? el.checked : el.type === 'range' ? +el.value : el.value; apply(); };
document.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => {
  S.mode = b.dataset.mode; apply(); if (cur >= 0) playAt(cur);
});
$('shuffle').onclick = () => { S.shuffle = !S.shuffle; apply(); };
$('openSet').onclick = () => $('settings').hidden = !$('settings').hidden;
$('play').onclick = () => {
  if (cur < 0) next(1);
  else if (engine === 'spotify') sp?.togglePlay();
  else if (audio.paused) audio.play().catch(() => playAt(cur));
  else audio.pause();
};
$('next').onclick = () => { fails = 0; next(1); };
$('prev').onclick = () => { fails = 0; next(-1); };
$('seek').oninput = e => {
  if (engine !== 'audio' || !audio.duration) return;
  const p = e.target.value / 1000;
  audio.currentTime = S.mode === 'snip' ? start + p * S.len : p * audio.duration;
};
$('find').oninput = render;
$('list').onchange = e => { if (e.target.files[0]) openList(e.target.files[0]); e.target.value = ''; };
$('audioFiles').onchange = e => addFiles(e.target.files);
$('clear').onclick = () => {
  if (!confirm('Очистить плейлист?')) return;
  stop(); tracks = []; local = []; history = []; cur = -1; save('tracks', []); show(); progress(0, 0);
};
const drop = $('drop');
drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
drop.ondragleave = () => drop.classList.remove('over');
drop.ondrop = e => {
  e.preventDefault(); drop.classList.remove('over');
  const files = [...e.dataTransfer.files];
  const list = files.find(f => /\.(csv|txt)$/i.test(f.name));
  if (list) openList(list); else addFiles(files);
};

/* ---------- установка на ПК ---------- */
let prompt_;
addEventListener('beforeinstallprompt', e => { e.preventDefault(); prompt_ = e; });
$('install').onclick = async () => {
  if (prompt_) { prompt_.prompt(); prompt_ = null; }
  else alert('Откройте сайт по https-адресу в Chrome или Edge и нажмите значок установки в адресной строке (или меню → «Установить приложение»). Если уже установлен, ищите «Мой Плеер» в меню Пуск.');
};
if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js');
apply(); show();
