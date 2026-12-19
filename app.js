// ---------- State (saved in the browser for now; a database comes later) ----------
const slim = ({ preview, why, ...rest }) => rest; // preview links expire and "why" is only a hint, so neither is stored
const uid = () => Math.random().toString(36).slice(2, 9);
function loadLists() {
  try {
    const raw = JSON.parse(localStorage.getItem('musicbox:lists'));
    if (raw?.lists?.length) return raw;
  } catch { /* fall through to a fresh start */ }
  // First run, or upgrading from the single-playlist version
  const old = JSON.parse(localStorage.getItem('musicbox:playlist') || '[]').map(slim);
  const id = uid();
  return { activeId: id, lists: [{ id, name: localStorage.getItem('musicbox:name') || 'My playlist', tracks: old }] };
}
const store = loadLists();
store.tombstones ??= {}; // ids of playlists deleted on purpose, so the deletion can sync to other devices
const sigOf = (tracks) => tracks.map((t) => t.id).join(',');
store.lists.forEach((l) => { l._sig = sigOf(l.tracks); });
const activeList = () => store.lists.find((l) => l.id === store.activeId) || store.lists[0];
let playlist = activeList().tracks;
const audio = new Audio();
let playingId = null;

const $ = (id) => document.getElementById(id);
const API_BASE = 'https://musibox.onrender.com';
const api = async (path) => {
  try {
    const response = await fetch(`${API_BASE}${path}`, { signal: AbortSignal.timeout(45000) }); // free hosts can take a while to wake up
    if (!response.ok) {
      const body = await response.text();
      let details = body.slice(0, 300);
      try {
        const payload = JSON.parse(body);
        details = payload.error || payload.message || details;
      } catch { /* Keep the response text for non-JSON errors. */ }
      throw new Error(`Request failed: ${response.status} ${path}${details ? ` — ${details}` : ''}`);
    }
    return await response.json();
  } catch (error) {
    console.error(`[API] GET ${path} failed:`, error);
    throw error;
  }
};

const apiPost = async (path, body, opts = {}) => {
  const response = await fetch(`${opts.base ?? API_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...opts.headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || `Request failed (${response.status})`), { status: response.status, data });
  return data;
};

let toastTimer;
function toast(msg, actionLabel, onAction) {
  const el = $('toast');
  el.replaceChildren(document.createTextNode(msg));
  if (actionLabel) {
    const b = document.createElement('button');
    b.className = 'toast-action'; b.textContent = actionLabel;
    b.onclick = () => { onAction(); el.classList.remove('show'); };
    el.append(b);
  }
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), actionLabel ? 7000 : 2600);
}

// ---------- Rendering ----------
const svgIcon = (inner, stroke) => `<svg viewBox="0 0 24 24" aria-hidden="true" ${stroke ? 'fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"' : 'fill="currentColor"'}>${inner}</svg>`;
const ICON = { // fixed strings, never built from song data
  play: svgIcon('<path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5Z"/>'),
  pause: svgIcon('<rect x="6.5" y="5" width="4" height="14" rx="1.3"/><rect x="13.5" y="5" width="4" height="14" rx="1.3"/>'),
  add: svgIcon('<path d="M12 5v14M5 12h14"/>', true),
  remove: svgIcon('<path d="M6 6l12 12M18 6 6 18"/>', true)
};
function trackRow(t, { action, onAction }) {
  const li = document.createElement('li');
  li.className = 'track' + (playingId === t.id ? ' is-playing' : '');
  li.dataset.tid = t.id;

  const img = document.createElement('img');
  img.src = t.cover || ''; img.alt = ''; img.loading = 'lazy'; img.draggable = false;

  const meta = document.createElement('div'); meta.className = 'meta';
  const title = document.createElement('div'); title.className = 'title'; title.textContent = t.title;
  const artist = document.createElement('div'); artist.className = 'artist'; artist.textContent = t.why ? `${t.artist} · ${t.why}` : t.artist;
  meta.append(title, artist);

  const play = document.createElement('button');
  play.className = 'icon' + (playingId === t.id ? ' playing' : '');
  play.innerHTML = playingId === t.id ? ICON.pause : ICON.play;
  play.setAttribute('aria-label', `Preview ${t.title}`);
  play.onclick = () => togglePreview(t);

  const act = document.createElement('button');
  act.className = 'icon ' + action;
  act.innerHTML = action === 'add' ? ICON.add : ICON.remove;
  act.setAttribute('aria-label', `${action === 'add' ? 'Add' : 'Remove'} ${t.title}`);
  act.onclick = () => onAction(t, li);

  li.append(img, meta, play, act);
  if (playingId === t.id) { const eq = document.createElement('span'); eq.className = 'eq'; eq.innerHTML = '<i></i><i></i><i></i>'; eq.setAttribute('aria-hidden', 'true'); li.append(eq); }
  return li;
}

function renderList(ul, tracks, opts) {
  // Only songs that weren't on screen before animate in (one after another), so the list doesn't re-flash on every change
  const before = new Set([...ul.children].map((li) => li.dataset.tid).filter(Boolean));
  let n = 0;
  ul.replaceChildren(...tracks.map((t) => {
    const li = trackRow(t, opts);
    if (before.has(t.id)) li.classList.add('still'); else li.style.setProperty('--i', Math.min(n++, 10));
    return li;
  }));
}

function skeleton(ul) {
  ul.innerHTML = '<li class="track skeleton"><span class="sk-img"></span><span class="sk-bars"></span></li>'.repeat(5);
}

function stateRow(ul, text, retry) {
  const li = document.createElement('li');
  li.className = 'state'; li.textContent = text;
  if (retry) {
    const b = document.createElement('button');
    b.className = 'ghost'; b.textContent = 'Retry'; b.onclick = retry;
    li.append(b);
  }
  ul.replaceChildren(li);
}

const addOpts = {
  action: 'add',
  onAction: (t, li) => {
    addTrack(t);
    li.classList.add('leaving');
    setTimeout(() => li.remove(), 250);
  }
};

function renderPlaylist() {
  const ul = $('playlist');
  renderList(ul, playlist, {
    action: 'remove',
    onAction: (t, li) => { li.classList.add('leaving'); setTimeout(() => removeTrack(t.id), 220); }
  });
  [...ul.children].forEach((li, i) => { li.draggable = true; li.dataset.id = playlist[i].id; });
  $('count').textContent = playlist.length;
  const secs = totalSeconds();
  $('total').textContent = secs ? `· ${fmtTotal(secs)}` : '';
  $('playAllBtn').disabled = playlist.length === 0;
  renderLists();
  $('empty').hidden = playlist.length > 0;
  $('exportBtn').disabled = playlist.length === 0;
  $('plSort').disabled = $('plFilter').disabled = playlist.length === 0;
  applyFilter();
  $('sugSlot').hidden = $('sugBox').hidden = playlist.length === 0;
  updateSuggestionsStickyState();
}

// ---------- Actions ----------
function persist() {
  localStorage.setItem('musicbox:lists', JSON.stringify({
    activeId: store.activeId,
    tombstones: store.tombstones,
    lists: store.lists.map((l) => ({ ...l, tracks: l.tracks.map(slim) }))
  }));
  scheduleSync();
}
function save() {
  const l = activeList();
  l.tracks = playlist;
  const sig = sigOf(playlist);
  if (sig !== l._sig) { l._sig = sig; l.updatedAt = Date.now(); } // only real changes count as "newer" when syncing
  persist();
}

function addTrack(t) { addTracks([t]); }
function addTracks(ts) {
  const fresh = ts.filter((t) => !playlist.some((p) => p.id === t.id));
  if (!fresh.length) return;
  playlist.push(...fresh); shownSuggestionIds.clear(); save(); renderPlaylist(); loadSuggestions();
  const c = $('count'); c.classList.remove('bump'); void c.offsetWidth; c.classList.add('bump');
}

function removeTrack(id) {
  const index = playlist.findIndex((p) => p.id === id);
  if (index < 0) return;
  const track = playlist[index], listId = store.activeId;
  playlist = playlist.filter((p) => p.id !== id); shownSuggestionIds.clear(); save(); renderPlaylist(); renderResults(); loadSuggestions();
  toast(`Removed “${track.title}”`, 'Undo', () => {
    if (store.activeId !== listId || playlist.some((p) => p.id === id)) return;
    playlist.splice(Math.min(index, playlist.length), 0, track);
    shownSuggestionIds.clear(); save(); renderPlaylist(); renderResults(); loadSuggestions();
  });
}

// Preview links expire, so saved songs fetch a fresh one when played
let playSeq = 0;
let nowPlaying = null;
const repaint = () => { renderPlaylist(); refreshResults(); updatePlayer(); };
const queueIndex = () => playlist.findIndex((t) => t.id === nowPlaying?.id);

// Starts a song from the beginning. Resolves true when it is playing (or when a newer click took over).
async function startTrack(t) {
  const seq = ++playSeq;
  const fresh = async () => (await api('/api/track/' + t.id)).preview;
  try {
    try { audio.src = t.preview || (await fresh()); await audio.play(); }
    catch { audio.src = await fresh(); await audio.play(); }
  } catch {
    return seq !== playSeq;
  }
  if (seq !== playSeq) return true;
  playingId = t.id; nowPlaying = t; repaint();
  return true;
}

async function togglePreview(t) {
  if (playingId === t.id) { audio.pause(); playingId = null; return repaint(); }
  if (nowPlaying?.id === t.id && audio.paused && audio.currentTime > 0 && !audio.ended) {
    try { await audio.play(); playingId = t.id; } catch { /* ignore */ }
    return repaint();
  }
  if (!(await startTrack(t))) toast('No preview available for this song');
}

// Plays playlist[i], skipping songs without a preview, moving in direction dir (1 or -1)
async function playIndex(i, dir = 1) {
  for (let k = i; k >= 0 && k < playlist.length; k += dir) if (await startTrack(playlist[k])) return true;
  return false;
}
// Shuffle / repeat / volume are remembered in the browser
const prefs = (() => { try { return JSON.parse(localStorage.getItem('musicbox:player')) || {}; } catch { return {}; } })();
let shuffleOn = !!prefs.shuffle;
let repeatMode = ['off', 'all', 'one'].includes(prefs.repeat) ? prefs.repeat : 'off';
audio.volume = Number.isFinite(prefs.volume) ? Math.min(1, Math.max(0, prefs.volume)) : 1;
const savePrefs = () => { try { localStorage.setItem('musicbox:player', JSON.stringify({ shuffle: shuffleOn, repeat: repeatMode, volume: audio.volume })); } catch { /* private mode */ } };
const shuffleTrail = []; // songs already played while shuffling, so "previous" goes back through them

function nextIndex(i) { // the song after i, or -1 when the playlist is over
  const n = playlist.length;
  if (shuffleOn && n > 1) { let k; do { k = Math.floor(Math.random() * n); } while (k === i); return k; }
  if (i + 1 < n) return i + 1;
  return repeatMode === 'all' ? 0 : -1;
}
async function step(dir) {
  const i = queueIndex();
  if (i < 0) return;
  if (dir < 0 && audio.currentTime > 3) { audio.currentTime = 0; return; }
  let target;
  if (dir > 0) {
    target = nextIndex(i);
    if (shuffleOn && target >= 0) { shuffleTrail.push(i); if (shuffleTrail.length > 50) shuffleTrail.shift(); }
  } else {
    target = shuffleOn && shuffleTrail.length ? shuffleTrail.pop() : i > 0 ? i - 1 : repeatMode === 'all' ? playlist.length - 1 : -1;
    if (target < 0) { audio.currentTime = 0; return; }
  }
  if (target < 0 || !(await playIndex(target, dir))) { audio.pause(); playingId = null; repaint(); }
}
audio.onended = () => {
  if (repeatMode === 'one') { audio.currentTime = 0; audio.play().catch(() => { }); return; }
  if (queueIndex() >= 0 && nextIndex(queueIndex()) >= 0) step(1); else { playingId = null; repaint(); }
};

function renderPlayerModes() {
  $('pShuffle').setAttribute('aria-pressed', String(shuffleOn));
  const rp = $('pRepeat');
  rp.dataset.mode = repeatMode;
  rp.setAttribute('aria-pressed', String(repeatMode !== 'off'));
  rp.title = rp.ariaLabel = repeatMode === 'one' ? 'Repeat this song (R)' : repeatMode === 'all' ? 'Repeat playlist (R)' : 'Repeat (R)';
  const level = audio.muted ? 0 : audio.volume;
  $('pVol').value = level;
  $('pVol').style.setProperty('--p', `${level * 100}%`);
  $('pMute').classList.toggle('muted', level === 0);
}
$('pShuffle').addEventListener('click', () => { shuffleOn = !shuffleOn; shuffleTrail.length = 0; savePrefs(); renderPlayerModes(); });
$('pRepeat').addEventListener('click', () => { repeatMode = { off: 'all', all: 'one', one: 'off' }[repeatMode]; savePrefs(); renderPlayerModes(); });
$('pVol').addEventListener('input', (e) => { audio.muted = false; audio.volume = Number(e.target.value); savePrefs(); renderPlayerModes(); });
$('pMute').addEventListener('click', () => { audio.muted = !audio.muted; renderPlayerModes(); });
renderPlayerModes();

// ---------- Player bar ----------
function updatePlayer() {
  document.body.classList.toggle('has-player', !!nowPlaying);
  document.body.classList.toggle('is-playing', !!playingId);
  $('player').hidden = !nowPlaying;
  updateSuggestionsStickyState();
  if (!nowPlaying) return;
  $('pCover').src = nowPlaying.cover || '';
  $('player').style.setProperty('--cover', nowPlaying.cover ? `url("${encodeURI(nowPlaying.cover)}")` : 'none');
  $('pTitle').textContent = nowPlaying.title;
  $('pArtist').textContent = nowPlaying.artist;
  $('pPlay').innerHTML = playingId === nowPlaying.id ? ICON.pause : ICON.play;
  $('pPrev').disabled = $('pNext').disabled = queueIndex() < 0;
}
const setSeekFill = () => $('pSeek').style.setProperty('--p', `${$('pSeek').value * 100}%`);
audio.addEventListener('timeupdate', () => { if (audio.duration) { $('pSeek').value = audio.currentTime / audio.duration; setSeekFill(); } });
$('pSeek').addEventListener('input', (e) => { if (audio.duration) audio.currentTime = e.target.value * audio.duration; setSeekFill(); });
$('pPlay').addEventListener('click', () => nowPlaying && togglePreview(nowPlaying));
$('pPrev').addEventListener('click', () => step(-1));
$('pNext').addEventListener('click', () => step(1));
$('pClose').addEventListener('click', () => { audio.pause(); playingId = null; nowPlaying = null; repaint(); });
$('playAllBtn').addEventListener('click', async () => {
  if (!(await playIndex(0, 1))) toast('No previews available for this playlist');
});

// ---------- Keyboard shortcuts: Space play/pause, N next, P previous, / search ----------
document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.target.closest?.('input, select, textarea, button, a')) return;
  if (document.querySelector('.modal:not([hidden])')) return;
  if (e.key === ' ') { e.preventDefault(); if (nowPlaying) togglePreview(nowPlaying); else if (playlist.length) playIndex(0, 1); }
  else if (e.key === 'n' || e.key === 'ArrowRight') step(1);
  else if (e.key === 'p' || e.key === 'ArrowLeft') step(-1);
  else if (e.key === 's') $('pShuffle').click();
  else if (e.key === 'r') $('pRepeat').click();
  else if (e.key === '/') { e.preventDefault(); $('q').focus(); }
});

// ---------- Playlist length ----------
const totalSeconds = () => playlist.reduce((sum, t) => sum + (t.duration || 0), 0);
const fmtTotal = (s) => {
  const min = Math.max(1, Math.round(s / 60));
  return min >= 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min} min`;
};

// ---------- Drag to reorder (mouse) ----------
const plUl = $('playlist');
let dragEl = null;
// Where the dragged song should land. A list only cares about the height; the icons grid also needs the side.
function dropTarget(x, y) {
  const items = [...plUl.children].filter((li) => li !== dragEl);
  const grid = plUl.classList.contains('view-icons');
  return items.find((li) => {
    const r = li.getBoundingClientRect();
    return grid ? y < r.top || (y <= r.bottom && x < r.left + r.width / 2) : y < r.top + r.height / 2;
  });
}
plUl.addEventListener('dragstart', (e) => {
  if (plUl.classList.contains('is-filtering')) return e.preventDefault(); // reordering a filtered list would be confusing
  dragEl = e.target.closest('li.track');
  if (!dragEl) return;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', dragEl.dataset.id);
  setTimeout(() => dragEl && dragEl.classList.add('dragging'), 0);
});
plUl.addEventListener('dragover', (e) => {
  if (!dragEl) return;
  e.preventDefault();
  plUl.insertBefore(dragEl, dropTarget(e.clientX, e.clientY) || null);
});
function commitOrder() {
  if (!dragEl) return;
  dragEl.classList.remove('dragging'); dragEl = null;
  const byId = new Map(playlist.map((t) => [t.id, t]));
  playlist = [...plUl.children].map((li) => byId.get(li.dataset.id)).filter(Boolean);
  save();
}
plUl.addEventListener('dragend', commitOrder);

// Touch / pen: press and drag a song's cover (mouse uses the native drag above)
const moveDragged = (x, y) => plUl.insertBefore(dragEl, dropTarget(x, y) || null);
plUl.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse' || !e.target.matches('img') || plUl.classList.contains('is-filtering')) return;
  dragEl = e.target.closest('li.track');
  if (!dragEl) return;
  dragEl.classList.add('dragging');
  e.target.setPointerCapture(e.pointerId);
});
plUl.addEventListener('pointermove', (e) => { if (dragEl && e.pointerType !== 'mouse') moveDragged(e.clientX, e.clientY); });
['pointerup', 'pointercancel'].forEach((ev) => plUl.addEventListener(ev, (e) => { if (e.pointerType !== 'mouse') commitOrder(); }));

// ---------- Results & suggestions ----------
let currentResults = [];
let currentSuggestions = [];
let resultsState = 'ok'; // ok | loading | error
let sugState = 'ok';
let searchSeq = 0; // makes sure only the latest search can update the list
let sugSeq = 0;
let retryResults = () => { };
const shownSuggestionIds = new Set();
const inPlaylist = (t) => playlist.some((p) => p.id === t.id);

function renderResults() {
  const ul = $('results');
  if (resultsState === 'loading') return skeleton(ul);
  if (resultsState === 'error') return stateRow(ul, 'Couldn’t load songs. The server may be waking up.', retryResults);
  const list = currentResults.filter((t) => !inPlaylist(t));
  if (!list.length) return stateRow(ul, 'No songs found.');
  renderList(ul, list, addOpts);
}
function renderSuggestions() {
  const ul = $('suggestions');
  if (sugState === 'loading') return skeleton(ul);
  const retry = () => loadSuggestions({ refresh: true });
  if (sugState === 'error') return stateRow(ul, 'Couldn’t load suggestions.', retry);
  const list = currentSuggestions.filter((t) => !inPlaylist(t));
  if (!list.length) return stateRow(ul, 'No suggestions right now.', retry);
  renderList(ul, list, addOpts);
}
function refreshResults() {
  renderResults();
  renderSuggestions();
}

async function loadResults(path, title) {
  const seq = ++searchSeq;
  $('findTitle').textContent = title;
  retryResults = () => loadResults(path, title);
  resultsState = 'loading'; renderResults();
  try {
    const data = await api(path);
    if (seq !== searchSeq) return;
    currentResults = data; resultsState = 'ok';
  } catch {
    if (seq !== searchSeq) return;
    currentResults = []; resultsState = 'error';
  }
  renderResults();
}
const showTrending = () => loadResults('/api/trending', 'Trending now');

let searchTimer;
$('q').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  searchSeq++; // invalidates any search still in flight
  const q = e.target.value.trim();
  if (!q) return showTrending();
  searchTimer = setTimeout(() => loadResults('/api/search?q=' + encodeURIComponent(q), `Results for “${q}”`), 300);
});

// ---------- Sticky suggestions box ----------
let stickyStateFrame;
function updateSuggestionsStickyState() {
  if (stickyStateFrame) cancelAnimationFrame(stickyStateFrame);
  stickyStateFrame = requestAnimationFrame(() => {
    const slot = $('sugSlot');
    const box = $('sugBox');
    if (slot.hidden) {
      box.classList.remove('is-sticky');
      return;
    }
    const stickyBottom = parseFloat(getComputedStyle(slot).getPropertyValue('--sticky-bottom'));
    const slotBottom = slot.getBoundingClientRect().bottom;
    box.classList.toggle('is-sticky', slotBottom > window.innerHeight - stickyBottom + 1);
  });
}
window.addEventListener('scroll', updateSuggestionsStickyState, { passive: true });
window.addEventListener('resize', updateSuggestionsStickyState);

function shuffleTracks(tracks) {
  const shuffled = [...tracks];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

async function loadSuggestions({ refresh = false } = {}) {
  const seq = ++sugSeq;
  if (!playlist.length) {
    currentSuggestions = []; sugState = 'ok';
    renderSuggestions();
    return;
  }

  const button = $('newRecsBtn');
  if (refresh) {
    button.disabled = true;
    button.textContent = 'Loading…';
  }
  if (refresh || !currentSuggestions.length) { sugState = 'loading'; renderSuggestions(); }

  const artists = [...new Set(playlist.map((t) => t.artistId))].slice(-3);
  const inList = new Set(playlist.map((t) => t.id));
  const previousSuggestionIds = new Set(currentSuggestions.map((t) => t.id));
  try {
    const seeds = playlist.slice(-3).map((t) => t.id).join(',');
    const sug = await api(`/api/suggestions?artists=${artists.join(',')}&tracks=${seeds}&mood=${encodeURIComponent(currentMood)}`);
    if (seq !== sugSeq) return;
    const eligible = sug.filter((t) => !inList.has(t.id));
    let unseen = eligible.filter((t) => !shownSuggestionIds.has(t.id));

    if (refresh && unseen.length === 0) {
      shownSuggestionIds.clear();
      unseen = eligible.filter((t) => !previousSuggestionIds.has(t.id));
    }

    currentSuggestions = shuffleTracks(unseen).slice(0, 5);
    if (refresh && currentSuggestions.length < 5) {
      const selected = new Set(currentSuggestions.map((t) => t.id));
      const fallback = eligible.filter((t) =>
        !selected.has(t.id) && !previousSuggestionIds.has(t.id)
      );
      currentSuggestions.push(...shuffleTracks(fallback).slice(0, 5 - currentSuggestions.length));
    }
    currentSuggestions.forEach((t) => shownSuggestionIds.add(t.id));
    sugState = 'ok';
  } catch (error) {
    if (seq !== sugSeq) return;
    currentSuggestions = []; sugState = 'error';
    console.error('Could not load recommendations:', error);
  } finally {
    if (refresh) {
      button.disabled = false;
      button.textContent = 'New recommendations';
    }
    if (seq === sugSeq) renderSuggestions();
  }
}

// ---------- Export & share ----------
const plTitle = () => $('plName').value.trim() || 'My playlist';
const mmss = (d) => `${Math.floor((d || 0) / 60)}:${String((d || 0) % 60).padStart(2, '0')}`;
const asText = () => `${plTitle()}\n` + playlist.map((t, i) => `${i + 1}. ${t.title} – ${t.artist}`).join('\n');
const asCsv = () => {
  const q = (s) => `"${String(s ?? '').replaceAll('"', '""')}"`;
  return '\ufeffTitle,Artist,Duration\n' +
    playlist.map((t) => [q(t.title), q(t.artist), mmss(t.duration)].join(',')).join('\n');
};
const copy = (text, ok) =>
  navigator.clipboard.writeText(text).then(() => toast(ok), () => toast('Couldn’t copy. Your browser blocked it.'));

const menu = $('exportMenu');
$('exportBtn').addEventListener('click', (e) => { e.stopPropagation(); menu.hidden = !menu.hidden; });
document.addEventListener('click', () => { menu.hidden = true; });
menu.addEventListener('click', (e) => {
  const act = e.target.dataset.act;
  if (act === 'share') openShareModal();
  if (act === 'oifeel') openPublishModal();
  if (act === 'text') copy(asText(), 'Playlist copied as text');
  if (act === 'csv') {
    const blob = new Blob([asCsv()], { type: 'text/csv;charset=utf-8' });
    const a = Object.assign(document.createElement('a'), {
      href: URL.createObjectURL(blob),
      download: plTitle().replace(/[^\w\-]+/g, '_') + '.csv'
    });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
});

// ---------- Modals ----------
function showModal(el) {
  el.hidden = false;
  const f = el.querySelector('select, input:not([type=checkbox]), textarea');
  if (f) setTimeout(() => f.focus(), 50);
}
const hideModal = (el) => { el.hidden = true; };
document.querySelectorAll('.modal').forEach((m) =>
  m.addEventListener('mousedown', (e) => { if (e.target === m) hideModal(m); }));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') document.querySelectorAll('.modal').forEach((m) => hideModal(m));
});

// ---------- Share: create a short link ----------
function openShareModal() {
  $('shareStep1').hidden = false; $('shareStep2').hidden = true;
  $('shareError').textContent = '';
  $('sharePwOn').checked = false; $('sharePwRow').hidden = true; $('sharePw').value = '';
  showModal($('shareModal'));
}
$('sharePwOn').addEventListener('change', (e) => {
  $('sharePwRow').hidden = !e.target.checked;
  if (e.target.checked) $('sharePw').focus();
});
$('shareCancel').addEventListener('click', () => hideModal($('shareModal')));
$('shareDone').addEventListener('click', () => hideModal($('shareModal')));
$('shareCopy').addEventListener('click', () => copy($('shareLink').value, 'Link copied'));
$('shareEmbedCopy').addEventListener('click', () => copy($('shareEmbed').value, 'Embed code copied'));

$('shareForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('shareError'); err.textContent = '';
  const usePw = $('sharePwOn').checked;
  const pw = $('sharePw').value;
  if (usePw && pw.length < 4) { err.textContent = 'The password needs at least 4 characters.'; return; }

  const btn = $('shareSubmit');
  btn.disabled = true; btn.textContent = 'Creating…';
  try {
    const body = { name: plTitle(), trackIds: playlist.map((t) => t.id), expiresIn: $('shareExpiry').value };
    if (usePw) body.password = pw;
    const res = await apiPost('/api/playlists', body);
    $('shareLink').value = `${location.origin}/playlist/${res.id}`;
    $('shareEmbedRow').hidden = !!res.protected; // protected playlists can't be embedded
    $('shareEmbed').value = `<iframe src="${location.origin}/embed/${res.id}" width="100%" height="420" style="border:0;border-radius:16px" loading="lazy"></iframe>`;
    $('shareInfo').textContent =
      (res.expiresAt ? `This link expires on ${new Date(res.expiresAt).toLocaleString()}.` : 'This link never expires.') +
      (res.protected ? ' It is protected by your password.' : '');
    $('shareStep1').hidden = true; $('shareStep2').hidden = false;
    $('shareLink').select();
  } catch (error) {
    err.textContent = error.status ? error.message : 'Couldn’t reach the server. Please try again.';
  } finally {
    btn.disabled = false; btn.textContent = 'Create link';
  }
});

// ---------- Opening shared playlists ----------
function applyShared(tracks, name) {
  createList(name, tracks);
  toast(`Saved as a new playlist: “${name}”`);
  return true;
}

// New short links: /playlist/XXXXXXX
let pendingShareId = null;
async function openSharedById(id, password = '') {
  const err = $('unlockError'); err.textContent = '';
  try {
    const data = await apiPost(`/api/playlists/${id}/open`, password ? { password } : {});
    hideModal($('unlockModal'));
    history.replaceState(null, '', '/');
    if (!data.tracks.length) return toast('Couldn’t load the songs. Please try again.');
    applyShared(data.tracks, data.name);
  } catch (e) {
    if (e.status === 401) {
      pendingShareId = id; $('unlockPw').value = '';
      showModal($('unlockModal'));
    } else if (e.status === 403 || e.status === 429) {
      err.textContent = e.status === 403 ? 'Wrong password. Try again.' : e.message;
      $('unlockPw').select();
    } else {
      hideModal($('unlockModal'));
      history.replaceState(null, '', '/');
      toast(e.status === 404 ? 'This playlist link has expired or doesn’t exist.' : 'Couldn’t open this playlist. Please try again.');
    }
  }
}
$('unlockForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (pendingShareId) openSharedById(pendingShareId, $('unlockPw').value);
});
$('unlockCancel').addEventListener('click', () => {
  hideModal($('unlockModal'));
  history.replaceState(null, '', '/');
});
function openSharedFromPath() {
  const m = location.pathname.match(/^\/playlist\/([A-Za-z0-9]{4,16})\/?$/);
  if (m) openSharedById(m[1]);
}

// Old long links (#n=...&t=...) keep working
async function loadShared() {
  const params = new URLSearchParams(location.hash.slice(1));
  const ids = (params.get('t') || '').split(',').filter((x) => /^\d+$/.test(x));
  if (!ids.length) return;
  history.replaceState(null, '', location.pathname);
  try {
    const tracks = await api('/api/tracks?ids=' + ids.join(','));
    if (!tracks.length) throw new Error('empty');
    applyShared(tracks, params.get('n') || 'Shared playlist');
  } catch {
    toast('Couldn’t open the shared playlist');
  }
}

// ---------- Playlist name ----------
$('plName').value = activeList().name;
$('plName').addEventListener('input', (e) => { activeList().name = e.target.value.slice(0, 40); activeList().updatedAt = Date.now(); persist(); renderLists(); });

// ---------- Theme (the saved theme is applied by a small script in <head> to avoid a flash) ----------
$('theme').addEventListener('click', () => {
  const dark = document.documentElement.classList.toggle('dark');
  localStorage.setItem('musicbox:theme', dark ? 'dark' : 'light');
});

// ---------- Account panel ----------
$('account').addEventListener('click', () => $('accountdiv').classList.toggle('show'));
$('closeAccount').addEventListener('click', () => $('accountdiv').classList.remove('show'));

// ---------- Multiple playlists ----------
function renderLists() {
  const sel = $('plSelect');
  sel.replaceChildren(...store.lists.map((l) => {
    const o = document.createElement('option');
    o.value = l.id;
    o.textContent = `${l.name} (${l.id === store.activeId ? playlist.length : l.tracks.length})`;
    return o;
  }));
  sel.value = store.activeId;
}
function switchTo(id, saveFirst = true) {
  if (saveFirst) save();
  store.activeId = id;
  playlist = activeList().tracks;
  $('plName').value = activeList().name;
  $('plFilter').value = '';
  currentSuggestions = []; shownSuggestionIds.clear(); persist();
  renderPlaylist(); renderResults(); loadSuggestions();
}
function createList(name, tracks) {
  save();
  store.lists.push({ id: uid(), name: (name || 'New playlist').slice(0, 40), tracks, updatedAt: Date.now(), _sig: sigOf(tracks) });
  switchTo(store.lists[store.lists.length - 1].id, false);
}
$('plSelect').addEventListener('change', (e) => switchTo(e.target.value));
$('plNew').addEventListener('click', () => createList('New playlist', []));
$('plDup').addEventListener('click', () => createList(`${plTitle()} (copy)`, playlist.map((t) => ({ ...t }))));
$('plClear').addEventListener('click', () => {
  if (!playlist.length) return;
  const prev = playlist, listId = store.activeId;
  playlist = []; shownSuggestionIds.clear(); save(); renderPlaylist(); renderResults(); loadSuggestions();
  toast('Playlist cleared', 'Undo', () => {
    if (store.activeId !== listId) return;
    playlist = prev; save(); renderPlaylist(); renderResults(); loadSuggestions();
  });
});
$('plDelete').addEventListener('click', () => {
  if (!confirm(`Delete “${plTitle()}”? This can’t be undone.`)) return;
  const i = store.lists.findIndex((l) => l.id === store.activeId);
  const [gone] = store.lists.splice(i, 1);
  store.tombstones[gone.id] = Date.now();
  if (!store.lists.length) store.lists.push({ id: uid(), name: 'My playlist', tracks: [] });
  switchTo(store.lists[Math.min(i, store.lists.length - 1)].id, false);
});

// ---------- Suggestions: add them all at once ----------
$('addAllBtn').addEventListener('click', () => {
  const list = currentSuggestions.filter((t) => !inPlaylist(t));
  if (!list.length) return;
  currentSuggestions = []; // shows the loading state while fresh ones arrive
  addTracks(list);
});

// ---------- Publish to oifeel. ----------
const OIFEEL = { api: '' }; // filled in from the server's OIFEEL_API setting (see /api/capabilities)
const getOifeel = () => { try { return JSON.parse(localStorage.getItem('musicbox:oifeel')); } catch { return null; } };
function showPublishStep(acc) {
  $('pubLogin').hidden = !!acc; $('pubForm').hidden = !acc;
  if (acc) $('pubUser').textContent = acc.name;
}
function openPublishModal() {
  if (!OIFEEL.api) return toast('Publishing isn’t set up on this server yet');
  $('pubError').textContent = ''; $('pubLoginError').textContent = '';
  showPublishStep(getOifeel());
  showModal($('pubModal'));
}
$('pubCancel').addEventListener('click', () => hideModal($('pubModal')));
$('pubLoginCancel').addEventListener('click', () => hideModal($('pubModal')));
$('pubLogout').addEventListener('click', (e) => { e.preventDefault(); clearSession(); showPublishStep(null); });

$('pubGoLogin').addEventListener('click', () => { hideModal($('pubModal')); $('accountdiv').classList.add('show'); });

$('pubForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const acc = getOifeel(), err = $('pubError'), btn = $('pubSubmit');
  err.textContent = ''; btn.disabled = true; btn.textContent = 'Publishing…';
  try {
    // 1) a public, never-expiring Musibox link  2) a post on oifeel. that points to it
    const share = await apiPost('/api/playlists', { name: plTitle(), trackIds: playlist.map((t) => t.id), expiresIn: 'never' });
    const post = await apiPost('/api/posts', {
      text: $('pubText').value.trim() || `🎧 ${plTitle()}`,
      emoji: '🎧', color: '#3b2ff0', textColor: '#ffffff',
      anonymous: $('pubAnon').checked,
      playlist: {
        shareId: share.id, name: plTitle(), count: playlist.length, durationSec: totalSeconds(),
        covers: playlist.map((t) => t.cover).filter(Boolean).slice(0, 4)
      }
    }, { base: OIFEEL.api, headers: { Authorization: `Bearer ${acc.token}` } });
    hideModal($('pubModal'));
    $('pubText').value = '';
    toast('Published to oifeel. 🎉', 'View post', () => window.open(`https://oifeel.netlify.app/app/#post-${encodeURIComponent(post.id)}`, '_blank', 'noopener'));
  } catch (error) {
    if (error.status === 401) {
      clearSession(); showPublishStep(null);
      $('pubLoginError').textContent = 'Your session expired. Please log in again.';
    } else {
      err.textContent = error.status ? error.message : 'Couldn’t reach the server. Please try again.';
    }
  } finally {
    btn.disabled = false; btn.textContent = 'Publish';
  }
});

// ---------- Mood & genre chips (needs Last.fm on the server) ----------
let caps = { lastfm: false, moods: [] };
let currentMood = '';
function renderMoods() {
  const box = $('moods');
  box.hidden = !caps.lastfm;
  box.replaceChildren(...['', ...caps.moods].map((m) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip' + (m === currentMood ? ' on' : '');
    b.textContent = m ? m[0].toUpperCase() + m.slice(1) : 'All';
    b.onclick = () => { currentMood = m; renderMoods(); loadSuggestions({ refresh: true }); };
    return b;
  }));
}

// ---------- Import a pasted song list ----------
$('plImport').addEventListener('click', () => { $('importResult').textContent = ''; showModal($('importModal')); });
$('importCancel').addEventListener('click', () => hideModal($('importModal')));
$('importForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const lines = $('importText').value.split('\n').map((l) => l.trim()).filter(Boolean);
  const out = $('importResult'); out.textContent = '';
  if (!lines.length) return;
  if (lines.length > 150) { out.textContent = 'Please import 150 songs or fewer at a time.'; return; }
  const btn = $('importSubmit'); btn.disabled = true; btn.textContent = 'Searching…';
  try {
    const data = await apiPost('/api/import', { lines });
    // older servers only send { tracks, missing }
    const results = data.results || [
      ...data.tracks.map((track) => ({ line: track.title, track })),
      ...data.missing.map((line) => ({ line, hint: line }))
    ];
    hideModal($('importModal'));
    openReview(results);
  } catch (error) {
    out.textContent = error.status ? error.message : 'Couldn’t reach the server. Please try again.';
  } finally {
    btn.disabled = false; btn.textContent = 'Find songs';
  }
});

// ---------- Review step: check, edit or remove songs before they are added ----------
const REVIEW_REASONS = {
  spotify_unreadable: 'Couldn’t read this Spotify link. Search for the song instead.',
  unsupported_link: 'Only Spotify song links and “Title – Artist” lines work for now.',
  no_match: 'No match found. Edit the search to find it.',
  error: 'Something went wrong with this line.'
};
let reviewItems = [];
let reviewAudio = null;
let reviewPlayingId = null;

function stopReviewAudio() {
  if (reviewAudio) { reviewAudio.pause(); reviewAudio = null; }
  if (reviewPlayingId !== null) { reviewPlayingId = null; renderReview(); }
}
new MutationObserver(() => { if ($('reviewModal').hidden) stopReviewAudio(); })
  .observe($('reviewModal'), { attributes: true, attributeFilter: ['hidden'] });

function openReview(results) {
  reviewItems = results.map((r) => ({
    line: r.line,
    track: r.track || null,
    via: r.via || '',
    reason: r.reason || '',
    query: r.hint || (r.track ? `${r.track.title} ${r.track.artist}` : r.line),
    editing: false, busy: false, options: null, focus: false
  }));
  renderReview();
  showModal($('reviewModal'));
}

const reviewReady = () => reviewItems.filter((it) => it.track && !inPlaylist(it.track));

function renderReview() {
  $('reviewList').replaceChildren(...reviewItems.map(buildReviewRow));
  const ready = reviewReady().length;
  const dups = reviewItems.filter((it) => it.track && inPlaylist(it.track)).length;
  const missing = reviewItems.filter((it) => !it.track).length;
  $('reviewSummary').textContent = [
    `${ready} ready to add`,
    dups ? `${dups} already in your playlist` : '',
    missing ? `${missing} not found (skipped unless you fix them with ✎)` : ''
  ].filter(Boolean).join(' · ');
  const confirm = $('reviewConfirm');
  confirm.disabled = ready === 0;
  confirm.textContent = ready ? `Add ${ready} song${ready === 1 ? '' : 's'}` : 'Nothing to add';
}

function reviewEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function buildReviewRow(item) {
  const dup = item.track && inPlaylist(item.track);
  const li = reviewEl('li', `review-row ${!item.track ? 'is-missing' : dup ? 'is-dup' : 'is-ok'}`);
  const main = reviewEl('div', 'review-main');

  const cover = reviewEl('img', 'review-cover'); cover.alt = ''; cover.loading = 'lazy';
  if (item.track && item.track.cover) cover.src = item.track.cover;

  const text = reviewEl('div', 'review-text');
  text.append(
    reviewEl('div', 'review-title', item.track ? item.track.title : item.query || item.line),
    reviewEl('div', 'review-sub', item.track ? item.track.artist : '')
  );
  const note = dup ? 'Already in your playlist'
    : !item.track ? (REVIEW_REASONS[item.reason] || REVIEW_REASONS.no_match)
    : item.via === 'spotify' ? 'Matched from your Spotify link' : '';
  if (note) text.append(reviewEl('div', 'review-note', note));

  const actions = reviewEl('div', 'review-actions');
  if (item.track) {
    const play = reviewEl('button', 'icon', reviewPlayingId === item.track.id ? '❚❚' : '▶');
    play.type = 'button'; play.setAttribute('aria-label', `Preview ${item.track.title}`);
    play.addEventListener('click', () => toggleReviewPreview(item.track));
    actions.append(play);
  }
  const edit = reviewEl('button', 'icon', '✎');
  edit.type = 'button'; edit.setAttribute('aria-label', 'Change this song');
  edit.addEventListener('click', () => { item.editing = !item.editing; item.focus = item.editing; renderReview(); });
  const remove = reviewEl('button', 'icon', '×');
  remove.type = 'button'; remove.setAttribute('aria-label', 'Remove this song');
  remove.addEventListener('click', () => { reviewItems = reviewItems.filter((it) => it !== item); renderReview(); });
  actions.append(edit, remove);

  main.append(cover, text, actions);
  li.append(main);
  if (item.editing) li.append(buildReviewEditor(item));
  return li;
}

function buildReviewEditor(item) {
  const box = reviewEl('div', 'review-edit');
  const row = reviewEl('div', 'review-edit-row');
  const input = reviewEl('input'); input.value = item.query; input.placeholder = 'Title and artist';
  input.setAttribute('aria-label', 'Search for a song');
  input.addEventListener('input', () => { item.query = input.value; });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); reviewSearch(item); } });
  const go = reviewEl('button', 'primary', item.busy ? 'Searching…' : 'Search');
  go.type = 'button'; go.disabled = item.busy;
  go.addEventListener('click', () => reviewSearch(item));
  row.append(input, go);
  box.append(row);
  if (item.options) {
    const list = reviewEl('ul', 'review-options');
    if (!item.options.length) list.append(reviewEl('li', 'muted', 'Nothing found. Try fewer words.'));
    item.options.forEach((t) => {
      const li = reviewEl('li');
      const pick = reviewEl('button', 'review-option'); pick.type = 'button';
      const img = reviewEl('img'); img.alt = ''; if (t.cover) img.src = t.cover;
      pick.append(img, reviewEl('span', '', `${t.title} · ${t.artist}`));
      pick.addEventListener('click', () => { item.track = t; item.via = ''; item.reason = ''; item.editing = false; item.options = null; renderReview(); });
      li.append(pick); list.append(li);
    });
    box.append(list);
  }
  if (item.focus) { item.focus = false; setTimeout(() => input.focus(), 0); }
  return box;
}

async function reviewSearch(item) {
  const q = item.query.replace(/\s[-–—]\s/g, ' ').trim();
  if (!q) return;
  item.busy = true; item.options = null; item.focus = true; renderReview();
  try { item.options = (await api('/api/search?q=' + encodeURIComponent(q))).slice(0, 5); }
  catch { item.options = []; }
  item.busy = false; renderReview();
}

async function toggleReviewPreview(track) {
  if (reviewPlayingId === track.id) return stopReviewAudio();
  if (reviewAudio) { reviewAudio.pause(); reviewAudio = null; }
  if (playingId) { audio.pause(); playingId = null; repaint(); } // silence the main player
  reviewPlayingId = track.id; renderReview();
  try {
    const url = track.preview || (await api('/api/track/' + track.id)).preview;
    if (reviewPlayingId !== track.id) return;
    reviewAudio = new Audio(url);
    reviewAudio.addEventListener('ended', stopReviewAudio);
    await reviewAudio.play();
  } catch {
    reviewAudio = null; reviewPlayingId = null; renderReview();
    toast('No preview available for this song');
  }
}

$('reviewBack').addEventListener('click', () => { hideModal($('reviewModal')); showModal($('importModal')); });
$('reviewConfirm').addEventListener('click', () => {
  const tracks = reviewReady().map((it) => it.track);
  if (!tracks.length) return;
  addTracks(tracks);
  hideModal($('reviewModal'));
  $('importText').value = '';
  toast(`Added ${tracks.length} song${tracks.length === 1 ? '' : 's'}`);
});

// ---------- Account (oifeel. login) and cloud sync ----------
function clearSession() { localStorage.removeItem('musicbox:oifeel'); renderAccount(); }
function renderAccount() {
  const a = getOifeel();
  $('acctOut').hidden = !!a; $('acctIn').hidden = !a;
  $('acctNotice').hidden = !!OIFEEL.api; $('acctLogin').hidden = !OIFEEL.api;
  if (a) $('acctUser').textContent = a.name; else $('acct2fa').hidden = true;
}
const loginMsg = (error) => error.status ? error.message : 'Couldn’t reach oifeel. Please try again.';
function finishLogin(data) {
  localStorage.setItem('musicbox:oifeel', JSON.stringify({ token: data.token, name: data.user.displayName }));
  $('acctPass').value = ''; $('acctCode').value = '';
  renderAccount(); toast(`Signed in as ${data.user.displayName}`); syncNow();
}
let pending2fa = null;
$('acctLogin').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('acctError'); err.textContent = '';
  try {
    const data = await apiPost('/api/auth/login', { displayName: $('acctName').value.trim(), password: $('acctPass').value }, { base: OIFEEL.api });
    if (data.requires2FA) {
      pending2fa = data.pendingToken;
      $('acct2faHint').textContent = data.method === 'email' ? 'We emailed you a verification code.' : 'Enter the code from your authenticator app.';
      $('acctLogin').hidden = true; $('acct2fa').hidden = false; $('acctCode').focus();
      return;
    }
    finishLogin(data);
  } catch (error) { err.textContent = loginMsg(error); }
});
$('acct2fa').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('acct2faError'); err.textContent = '';
  try {
    finishLogin(await apiPost('/api/auth/login/2fa/verify', { pendingToken: pending2fa, code: $('acctCode').value.trim() }, { base: OIFEEL.api }));
  } catch (error) { err.textContent = loginMsg(error); }
});
$('acctLogout').addEventListener('click', () => { clearSession(); $('acctLogin').hidden = !OIFEEL.api; toast('Logged out. Your playlists stay on this device.'); });
$('acctSyncBtn').addEventListener('click', () => syncNow());

async function apiAuth(method, path, body) {
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getOifeel().token}` },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(45000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || `Request failed (${response.status})`), { status: response.status });
  return data;
}

// Merge by playlist id: the most recently changed copy wins; deletions travel as tombstones
function mergeLists(local, remote, tombstones) {
  const byId = new Map();
  local.filter((l) => !(l.tracks.length === 0 && l.name === 'My playlist' && remote.length && !remote.some((r) => r.id === l.id)))
    .forEach((l) => byId.set(l.id, l)); // a brand-new empty default playlist shouldn't pile up next to your cloud ones
  for (const r of remote) {
    const l = byId.get(r.id);
    if (!l || (r.updatedAt || 0) > (l.updatedAt || 0)) byId.set(r.id, { ...r, _sig: sigOf(r.tracks) });
  }
  for (const [id, ts] of Object.entries(tombstones)) {
    const l = byId.get(id);
    if (l && (l.updatedAt || 0) <= ts) byId.delete(id);
  }
  return [...byId.values()];
}

let syncTimer, syncing = false;
const setSyncText = (t) => { $('acctSync').textContent = t; };
function scheduleSync() {
  if (syncing || !getOifeel()) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(syncNow, 3000); // wait for a pause in editing
}
async function syncNow() {
  if (!getOifeel() || syncing) return;
  syncing = true; setSyncText('Syncing…');
  try {
    save(); // include the list being edited
    const cloud = await apiAuth('GET', '/api/me/playlists');
    store.tombstones = { ...cloud.tombstones, ...store.tombstones };
    let merged = mergeLists(store.lists, cloud.lists, store.tombstones);
    if (!merged.length) merged = [{ id: uid(), name: 'My playlist', tracks: [], updatedAt: Date.now() }];
    const before = JSON.stringify(store.lists.map((l) => [l.id, l.updatedAt]));
    store.lists = merged;
    if (!store.lists.some((l) => l.id === store.activeId)) store.activeId = store.lists[0].id;
    const changed = before !== JSON.stringify(store.lists.map((l) => [l.id, l.updatedAt]));
    playlist = activeList().tracks;
    $('plName').value = activeList().name;
    localStorage.setItem('musicbox:lists', JSON.stringify({ activeId: store.activeId, tombstones: store.tombstones, lists: store.lists.map((l) => ({ ...l, tracks: l.tracks.map(slim) })) }));
    if (changed) { renderPlaylist(); renderResults(); loadSuggestions(); }
    await apiAuth('PUT', '/api/me/playlists', {
      lists: store.lists.map(({ id, name, tracks, updatedAt }) => ({ id, name, updatedAt: updatedAt || 0, tracks: tracks.map(slim) })),
      tombstones: store.tombstones
    });
    setSyncText(`Synced at ${new Date().toLocaleTimeString()}`);
  } catch (e) {
    if (e.status === 401) { clearSession(); toast('Your session expired. Please log in again.'); }
    else setSyncText('Couldn’t sync. We’ll try again on your next change.');
  } finally { syncing = false; }
}

// Ask the server what it supports (Last.fm, oifeel. accounts), then switch those features on
async function initCapabilities() {
  try { caps = { ...caps, ...(await api('/api/capabilities')) }; } catch { /* keep the defaults */ }
  if (!OIFEEL.api) OIFEEL.api = caps.oifeel || '';
  renderMoods(); renderAccount(); syncNow();
}

// ---------- Start ----------
$('newRecsBtn').addEventListener('click', () => loadSuggestions({ refresh: true }));
renderPlaylist(); showTrending(); loadSuggestions(); loadShared(); openSharedFromPath(); initCapabilities();

// ---------- Playlist view: normal / compact lines / icons only ----------
const VIEWS = ['normal', 'compact', 'icons'];
function setView(v, remember = true) {
  if (!VIEWS.includes(v)) v = 'normal';
  plUl.classList.remove('view-compact', 'view-icons');
  if (v !== 'normal') plUl.classList.add(`view-${v}`);
  plUl.querySelectorAll('.open').forEach((li) => li.classList.remove('open'));
  document.querySelectorAll('.view-btn').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === v)));
  if (remember) { try { localStorage.setItem('musicbox:view', v); } catch { /* private mode: the view just isn't remembered */ } }
}
document.querySelectorAll('.view-btn').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
let savedView = 'normal';
try { savedView = localStorage.getItem('musicbox:view') || 'normal'; } catch { /* use the default */ }
setView(savedView, false);

// Icons view on touch screens: tap a cover to show its info and buttons (tap again to hide)
plUl.addEventListener('click', (e) => {
  if (!plUl.classList.contains('view-icons') || e.target.closest('button') || !matchMedia('(hover: none)').matches) return;
  const li = e.target.closest('li.track');
  if (!li) return;
  const wasOpen = li.classList.contains('open');
  plUl.querySelectorAll('.open').forEach((x) => x.classList.remove('open'));
  li.classList.toggle('open', !wasOpen);
});

// ---------- Find in playlist + sort ----------
function norm(s) { return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(); } // "Beyoncé" matches "beyonce" (a function, so it exists before the first render)
function applyFilter() {
  const ul = $('playlist');
  const q = norm($('plFilter').value.trim());
  ul.classList.toggle('is-filtering', !!q);
  let shown = 0;
  [...ul.children].forEach((li, i) => {
    const t = playlist[i];
    const hit = !q || (t && norm(`${t.title} ${t.artist}`).includes(q));
    li.classList.toggle('filtered-out', !hit);
    li.draggable = !q;
    if (hit) shown++;
  });
  $('plNoMatch').hidden = !q || shown > 0 || !playlist.length;
}
$('plFilter').addEventListener('input', applyFilter);
$('plFilter').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.target.value = ''; applyFilter(); e.target.blur(); } });

const cmp = (a, b) => String(a || '').localeCompare(String(b || ''), undefined, { sensitivity: 'base', numeric: true });
const SORTS = {
  title: ['title A–Z', (a, b) => cmp(a.title, b.title)],
  artist: ['artist A–Z', (a, b) => cmp(a.artist, b.artist) || cmp(a.title, b.title)],
  short: ['shortest first', (a, b) => (a.duration || 0) - (b.duration || 0)],
  long: ['longest first', (a, b) => (b.duration || 0) - (a.duration || 0)],
  reverse: ['reversed', null]
};
// Rows glide to their new place (FLIP): measure, re-render, then animate from the old spot
function withFlip(change) {
  const ul = $('playlist');
  const before = new Map([...ul.children].map((li) => [li.dataset.tid, li.getBoundingClientRect()]));
  change();
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  [...ul.children].forEach((li) => {
    const from = before.get(li.dataset.tid), to = li.getBoundingClientRect();
    if (!from) return;
    const dx = from.left - to.left, dy = from.top - to.top;
    if (dx || dy) li.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: 550, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
  });
}
$('plSort').addEventListener('change', (e) => {
  const key = e.target.value;
  e.target.value = ''; // the menu is an action, not a setting
  const sort = SORTS[key];
  if (!sort || playlist.length < 2) return;
  const previous = [...playlist], listId = store.activeId;
  withFlip(() => { playlist = key === 'reverse' ? [...playlist].reverse() : [...playlist].sort(sort[1]); save(); renderPlaylist(); });
  toast(`Sorted: ${sort[0]}`, 'Undo', () => {
    if (store.activeId !== listId) return;
    withFlip(() => { playlist = previous; save(); renderPlaylist(); });
  });
});

// ---------- Install as an app + offline ----------
let installPrompt = null;
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installPrompt = e; $('installBtn').hidden = false; });
$('installBtn').addEventListener('click', async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice.catch(() => { });
  installPrompt = null; $('installBtn').hidden = true;
});
addEventListener('appinstalled', () => { $('installBtn').hidden = true; });
addEventListener('offline', () => toast('You’re offline. Your playlists are still here; search and previews need a connection.'));
addEventListener('online', () => toast('Back online'));
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => { }));
}