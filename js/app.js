/* =====================================================================
 * app.js - user interface, tripmeter and auto-scroll.
 * All distances are kept in metres; the screen shows km.
 * ===================================================================== */

import { CDN, DEFAULT_SETTINGS, KEYMAP } from './config.js';
import { GpsFilter, interpolate } from './geo.js';
import { parseRoadbook, sniff } from './parser.js';
import { drawTulip } from './tulip.js';
import { demoRoadbook } from './demo.js';
import { PdfView } from './pdfview.js';
import * as store from './storage.js';

const $ = id => document.getElementById(id);
const km = m => (m / 1000).toFixed(2);

/* ============================== State ================================ */

const settings = { ...DEFAULT_SETTINGS, ...store.load('settings', {}) };
settings.crop = { ...DEFAULT_SETTINGS.crop, ...settings.crop };

const trip = { total: 0, base: 0 };     // partial = total - base
let book = null;                        // {type:'wp'|'pdf', name, key, points:[{m,y}], ...}
let follow = true;                      // strip follows the distance
let calibrating = false;
let current = -1;                       // index of the last point passed
const sim = { on: false, playing: false, stash: null };
const gps = { watch: null, filter: null, lastFix: 0, heading: null };
let lastReport = null, lastFile = null;

const scroller = $('scroller'), strip = $('strip');

/* =========================== Small helpers =========================== */

let toastTimer;
function toast(text, { bad = false, ms = 3500 } = {}) {
  const t = $('toast');
  t.textContent = text; t.classList.toggle('bad', bad); t.hidden = false;
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
const hideToast = () => { $('toast').hidden = true; };

function saveSettings() { store.save('settings', settings); }

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;       // never innerHTML: files are untrusted
  return e;
}
function image(src) { const i = el('img'); i.src = src; i.alt = ''; return i; }

/** "12,34" or "12.34" -> metres, or null */
function readKm(input) {
  const s = input.value.trim().replace(',', '.');
  return /^\d+(\.\d*)?$|^\.\d+$/.test(s) ? parseFloat(s) * 1000 : null;
}

/* ================= CDN libraries, loaded when needed ================= */

const libs = {};
function loadScript({ url, integrity }) {
  return libs[url] ??= new Promise((ok, fail) => {
    const s = document.createElement('script');
    Object.assign(s, { src: url, integrity, crossOrigin: 'anonymous', onload: ok });
    s.onerror = () => { delete libs[url]; s.remove(); fail(new Error('A required library could not be downloaded. Go online once and try again.')); };
    document.head.append(s);
  });
}
async function getJSZip() { await loadScript(CDN.jszip); return window.JSZip; }
async function getPdfLib() {
  await loadScript(CDN.pdf);
  const lib = window.pdfjsLib;
  if (!lib.GlobalWorkerOptions.workerSrc) {
    // Workers must be same-origin, so the CDN file goes through a blob: URL.
    const r = await fetch(CDN.pdfWorker.url, { integrity: CDN.pdfWorker.integrity });
    lib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(await r.blob());
  }
  return lib;
}

/* ========================= Opening a roadbook ======================== */

let openToken = 0;

/** @param opts.restore keep the saved trip  @param opts.force see parser.js */
async function openBuffer(name, buffer, opts = {}) {
  const token = ++openToken;
  toast('Loading ' + name, { ms: 0 });
  try {
    if (sniff(buffer) === 'pdf') {
      const view = new PdfView(strip);
      await view.load(await getPdfLib(), buffer, CDN.cMaps, (i, n) => toast(`Loading page ${i} of ${n}`, { ms: 0 }));
      if (token !== openToken) return view.destroy();
      lastReport = null;
      showBook({ type: 'pdf', name, key: `${name}|${buffer.byteLength}`, view, points: [] }, opts);
    } else {
      const { model, report } = await parseRoadbook(name, buffer, getJSZip, opts);
      if (token !== openToken) return;
      lastReport = report;
      if (!model) { hideToast(); lastFile = { name, buffer }; showInspector(); return; }
      showBook({ type: 'wp', name, model, points: [] }, opts);
      if (model.warnings.length) toast(model.warnings.join(' '), { ms: 8000 });
    }
    lastFile = { name, buffer, force: !!opts.force };
    if (!opts.restore) store.saveFile(lastFile);
  } catch (e) {
    if (token !== openToken) return;
    console.error(e);
    const why = e.name === 'PasswordException' ? 'it is password protected.' : e.message;
    toast(`Could not open ${name}: ${why}`, { bad: true, ms: 9000 });
  }
}

async function openDemo(opts = {}) {
  await openBuffer('Demo roadbook.rdbk', new TextEncoder().encode(JSON.stringify(demoRoadbook())).buffer, { ...opts, restore: true, demo: true, fresh: !opts.restore });
  if (!opts.restore) store.saveFile({ demo: true });
}

function showBook(next, opts) {
  if (sim.on) exitSim(true);
  setCalibrating(false);
  book?.view?.destroy();
  book = next;
  strip.replaceChildren(); strip.style.height = '';
  $('welcome').hidden = true; $('line').hidden = false;
  hideToast(); closeDialogs();
  if (book.type === 'wp') renderWaypoints(book.model);
  if (opts.restore && !opts.fresh) { Object.assign(trip, store.load('trip', {})); }
  else { trip.total = trip.base = 0; saveTrip(); }
  current = -1;
  follow = true;
  relayout(true);
  current = indexAt(trip.total);          // do not disturb a restored partial
  afterTripChange(true);
  requestWake();
  if (book.type === 'pdf' && book.marks.length < 2) setCalibrating(true);
}

/* =================== Waypoint table (.rdbk and demo) ================= */

function renderWaypoints(model) {
  const frag = document.createDocumentFragment();
  const block = b => {
    const d = el('div', 'block');
    if (b.image) d.append(image(b.image));
    if (b.text) d.append(el('div', '', b.text));
    if (b.audio) {
      const btn = el('button', '', 'Play voice note');
      btn.onclick = () => new Audio(b.audio).play().catch(() => toast('This voice note cannot be played here.', { bad: true }));
      d.append(btn);
    }
    return d.childNodes.length ? d : null;
  };
  for (const w of model.waypoints) {
    const at = p => w.blocks.filter(b => b.placement === p).map(block).filter(Boolean);
    frag.append(...at('before'));

    const row = el('div', 'wp');
    const dist = el('div', 'dist'), foot = el('div', 'foot');
    foot.append(el('span', 'part', km(w.partialM)), el('span', 'num', String(w.num)));
    dist.append(el('div', 'total', km(w.m)), foot);

    const draw = el('div', 'draw');
    draw.append(drawTulip(w.tulip, w.danger));

    const txt = el('div', 'txt');
    if (w.wpType) txt.append(el('span', 'badge', w.wpType));
    if (w.cap !== null) {
      const c = el('div', 'cap', `${Math.round(w.cap)}°`);
      c.prepend(el('small', '', 'CAP '));
      if (w.capType && w.capType !== 'exit') c.append(el('small', 'kind', w.capType));
      txt.append(c);
    }
    if (w.speedLimit !== null) txt.append(el('span', 'limit' + (w.speedLimit ? '' : ' end'), w.speedLimit ? String(w.speedLimit) : 'km/h'));
    if (w.text) txt.append(el('div', '', w.text));
    txt.append(...w.noteImages.map(image), ...at('side'));

    row.append(dist, draw, txt);
    w.row = row;
    frag.append(row, ...at('after'));
  }
  strip.append(frag);
}

/* ====================== Layout: distance <-> pixel =================== */

let laidOut = '';                       // what the PDF strip was last built for

function relayout(force = false) {
  if (!book) return;
  const H = scroller.clientHeight, lineY = Math.round(H * settings.linePct / 100);
  // Room above and below, so that any distance can reach the reading line.
  $('roomAbove').style.height = lineY + 'px';
  $('roomBelow').style.height = H - lineY + 'px';
  $('line').style.top = lineY + 'px';

  if (book.type === 'pdf') {
    const crop = settings.cropOn ? settings.crop : { top: 0, bottom: 0, left: 0, right: 0 };
    const spec = JSON.stringify([strip.clientWidth, settings.pdfCols, crop]);
    if (force || spec !== laidOut) {
      const pos = !force && book.view.slices.length ? book.view.yToPos(scroller.scrollTop) : null;
      const sameCols = pos && book.view.cols === settings.pdfCols;
      book.view.layout({ width: strip.clientWidth, cols: settings.pdfCols, crop });
      laidOut = spec;
      loadMarks();
      if (sameCols && !follow) scroller.scrollTop = book.view.posToY(pos);
    }
  } else {
    book.points = book.model.waypoints.map(w => ({ m: w.m, y: w.row.offsetTop + w.row.offsetHeight / 2 }));
  }
  if (follow) jumpToLive();
  updatePdf(true);
}

/** Strip pixel for a distance, or null when a PDF is not calibrated. */
function yFor(m) {
  if (!book) return null;
  if (book.type === 'wp') return interpolate(book.points, m);
  if (book.points.length < 2) return null;
  return Math.max(0, Math.min(book.view.height, interpolate(book.points, m, true)));
}
/** Distance for a strip pixel (used by the preview and the simulator). */
function mFor(y) {
  if (!book || book.points.length < 2) return null;
  return interpolate(book.points.map(p => ({ m: p.y, y: p.m })), y, book.type === 'pdf');
}
/** Index of the last point at or before a distance (-1 = none). */
function indexAt(m) {
  let i = -1;
  while (book && i + 1 < book.points.length && book.points[i + 1].m <= m + 0.5) i++;
  return i;
}

new ResizeObserver(() => relayout()).observe(scroller);
new ResizeObserver(() => { if (book?.type === 'wp') relayout(); }).observe(strip);

/* ============================ Auto-scroll ============================ */

let scrollPos = 0, frameId = 0, lastT = 0;

function jumpToLive() {
  const y = yFor(trip.total);
  if (y !== null) { scrollPos = y; scroller.scrollTop = y; }
}
function kick() { if (!frameId) { lastT = performance.now(); frameId = requestAnimationFrame(frame); } }

/** Runs only while something moves, to spare the battery. */
function frame(t) {
  // frameId stays set until the end, so that kick() cannot start a second loop.
  const dt = Math.min(0.25, Math.max(0, (t - lastT) / 1000));
  lastT = t;
  if (sim.playing) simStep(dt);
  let busy = sim.playing;
  const y = follow && !calibrating ? yFor(trip.total) : null;
  if (y !== null) {
    // Ease towards the target: GPS arrives about once a second, the strip glides.
    scrollPos += (y - scrollPos) * (1 - Math.exp(-dt / (sim.playing ? 0.1 : 0.35)));
    if (Math.abs(y - scrollPos) < 0.4) scrollPos = y; else busy = true;
    scroller.scrollTop = scrollPos;
  }
  frameId = busy ? requestAnimationFrame(frame) : 0;
}

let pdfY = -1e9;
function updatePdf(force) {
  if (book?.type !== 'pdf') return;
  const y = scroller.scrollTop, H = scroller.clientHeight;
  if (force || Math.abs(y - pdfY) > H / 4) { pdfY = y; book.view.update(y - H * settings.linePct / 100, H); }
}
scroller.addEventListener('scroll', () => { updatePdf(); if (!follow) showLineTag(); }, { passive: true });

function setFollow(on) {
  if (on && !follow) {
    scroller.style.overflowY = 'hidden';                 // stops leftover momentum on iOS
    requestAnimationFrame(() => { scroller.style.overflowY = ''; });
    scrollPos = scroller.scrollTop;
  }
  follow = on;
  const b = $('btnFollow');
  b.innerHTML = on ? 'Lock<small>scroll</small>' : 'Live<small>follow</small>';
  b.classList.toggle('on', !on);
  $('line').classList.toggle('preview', !on);
  showLineTag();
  kick();
}

// Dragging the strip by hand locks the auto-scroll by itself.
let touchY = null;
scroller.addEventListener('touchstart', e => { touchY = e.touches[0].clientY; }, { passive: true });
scroller.addEventListener('touchmove', e => {
  if (follow && !calibrating && book && touchY !== null && Math.abs(e.touches[0].clientY - touchY) > 14) setFollow(false);
}, { passive: true });
scroller.addEventListener('wheel', () => { if (follow && !calibrating && book) setFollow(false); }, { passive: true });

/* ============================= Tripmeter ============================= */

let savedAt = 0;
function saveTrip() { if (!sim.on) { store.save('trip', trip); savedAt = Date.now(); } }

function setTotal(m) {
  trip.total = Math.max(0, m);
  afterTripChange();
}

function afterTripChange(force = false) {
  const i = indexAt(trip.total);
  if (i !== current || force) {
    if (i !== current) {
      current = i;
      // As in the printed roadbook, the partial restarts at every note.
      if (book?.type === 'wp' && i >= 0) trip.base = book.points[i].m;
    }
    if (book?.type === 'wp') book.model.waypoints.forEach((w, k) => {
      w.row.classList.toggle('past', k < i);
      w.row.classList.toggle('next', k === i + 1);
    });
  }
  $('hTotal').textContent = km(trip.total);
  $('hPartial').textContent = km(Math.max(0, trip.total - trip.base));
  showLineTag();
  if (Date.now() - savedAt > 2000) saveTrip();
  kick();
}

/** Tag at the top of the strip: distance left to the next note, or the preview position. */
function showLineTag() {
  let text = '';
  if (book) {
    if (!follow) { const m = mFor(scroller.scrollTop); if (m !== null) text = `preview ${km(Math.max(0, m))}`; }
    else if (book.points[current + 1] && book.points.length > 2) text = `next in ${km(book.points[current + 1].m - trip.total)}`;
  }
  $('lineTag').textContent = text;
}

const adjust = m => setTotal(trip.total + m);

const snapped = { i: -1, t: 0 };
/** Snap the trip to the next (+1) or previous (-1) note / PDF marker. */
function snap(dir) {
  const pts = book?.points || [];
  if (!pts.length) return toast(book ? 'Calibrate the PDF first.' : 'Open a roadbook first.');
  let i;
  if (Date.now() - snapped.t < 2500 && snapped.i >= 0) i = snapped.i + dir;       // repeated taps walk through the notes
  else if (dir > 0) i = pts.findIndex(p => p.m > trip.total + 1);
  else { i = pts.length - 1; while (i >= 0 && pts[i].m >= trip.total - 1) i--; }
  if (i < 0 || i >= pts.length) return toast(dir > 0 ? 'Last note reached.' : 'First note reached.');
  Object.assign(snapped, { i, t: Date.now() });
  trip.base = pts[i].m;
  setTotal(pts[i].m);
  setFollow(true);
}

function resetTrip() {
  trip.total = trip.base = 0; snapped.t = 0; current = -1;
  gps.filter?.reset();
  afterTripChange(true); setFollow(true); saveTrip();
}

/* ================================ GPS ================================ */

function startGps() {
  if (!window.isSecureContext) return toast('GPS needs an https:// address. See the README.', { bad: true, ms: 8000 });
  if (!navigator.geolocation) return toast('This browser has no geolocation.', { bad: true });
  if (sim.on) exitSim();
  gps.filter = new GpsFilter(settings);
  gps.lastFix = 0;
  watchPosition();
  $('btnGps').innerHTML = 'Stop<small>GPS</small>';
  $('btnGps').classList.replace('go', 'on');
  showGps('waiting', '--', true);
  requestWake();
}
function watchPosition() {
  if (gps.watch !== null) navigator.geolocation.clearWatch(gps.watch);
  gps.watch = navigator.geolocation.watchPosition(onFix, onGpsError, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
}
function stopGps() {
  if (gps.watch !== null) navigator.geolocation.clearWatch(gps.watch);
  gps.watch = null;
  $('btnGps').innerHTML = 'Start<small>GPS</small>';
  $('btnGps').classList.replace('on', 'go');
  showGps('GPS off', '--', false);
  $('hSpeed').textContent = $('hCap').textContent = '--';
  saveTrip();
}
function showGps(label, value, weak) {
  $('hGps').textContent = label; $('hAcc').textContent = value; $('gAcc').classList.toggle('weak', weak);
}

function onFix(p) {
  if (gps.watch === null || sim.on) return;
  const c = p.coords;
  gps.lastFix = Date.now();
  const r = gps.filter.push({ lat: c.latitude, lon: c.longitude, accuracy: c.accuracy, speed: c.speed, time: p.timestamp });
  const weak = r.status === 'poor';
  showGps(weak ? 'GPS weak' : 'GPS', '±' + Math.round(c.accuracy), weak);

  const speed = Number.isFinite(c.speed) && c.speed >= 0 ? c.speed : r.speed ?? 0;
  if (!weak || c.speed !== null) $('hSpeed').textContent = speed < 0.5 ? '0' : Math.round(speed * 3.6);
  // The compass course is only meaningful in motion: otherwise keep the last one.
  if (Number.isFinite(c.heading) && c.heading >= 0 && speed > 1) gps.heading = c.heading;
  else if (r.heading !== undefined) gps.heading = r.heading;
  $('hCap').textContent = gps.heading === null ? '--' : `${Math.round(gps.heading) % 360}°`;

  if (r.added) {
    setTotal(trip.total + r.added);
    if (r.gap) toast(`GPS was interrupted: ${km(r.added)} km added in a straight line. Check your trip.`, { ms: 6000 });
  }
}

function onGpsError(e) {
  if (e.code === 1) {
    stopGps();
    toast('Location is blocked. Allow it (Precise) for this site or app in the phone settings, then press Start again.', { bad: true, ms: 10000 });
  } else showGps('no signal', '--', true);
}
setInterval(() => {                       // no news for a while: say so
  if (gps.watch !== null && gps.lastFix && Date.now() - gps.lastFix > 6000) { showGps('no signal', '--', true); $('hSpeed').textContent = '--'; }
}, 2000);

/* ============================= Simulation ============================ */

function enterSim() {
  closeDialogs();
  if (!book) return toast('Open a roadbook or the demo first.');
  if (sim.on) return;
  if (calibrating) setCalibrating(false);
  if (gps.watch !== null) stopGps();
  saveTrip();
  sim.on = true; sim.stash = { ...trip };          // your real trip comes back afterwards
  $('simBar').hidden = false;
  showGps('SIM', '--', false);
  if (book.points.length < 2) toast('Calibrate the PDF to see it scroll.');
}
function exitSim(silent) {
  playSim(false);
  sim.on = false;
  $('simBar').hidden = true;
  Object.assign(trip, sim.stash);
  current = indexAt(trip.total);
  showGps('GPS off', '--', false);
  $('hSpeed').textContent = $('hCap').textContent = '--';
  afterTripChange(true);
  if (!silent) toast(`Simulation ended. Trip back to ${km(trip.total)} km.`);
}
function playSim(on) {
  if (on && trip.total >= simEnd()) resetTrip();
  sim.playing = on;
  $('btnSimPlay').textContent = on ? 'Pause' : 'Play';
  $('btnSimPlay').classList.toggle('on', on);
  $('hSpeed').textContent = on ? settings.simSpeed : '0';
  if (on) { setFollow(true); requestWake(); }
}
function simEnd() {
  if (!book || !book.points.length) return Infinity;
  return book.type === 'pdf' ? mFor(book.view.height) ?? Infinity : book.points[book.points.length - 1].m;
}
function simStep(dt) {
  const end = simEnd(), next = trip.total + settings.simSpeed / 3.6 * dt;
  setTotal(Math.min(next, end));
  const w = book.type === 'wp' ? book.model.waypoints[Math.max(0, current)] : null;
  const heading = w ? w.bearingOut ?? w.cap : null;
  $('hCap').textContent = heading === null ? '--' : `${Math.round(heading) % 360}°`;
  if (next >= end) { playSim(false); toast('End of the roadbook.'); }
}

/* ========================== PDF calibration ========================== */

// Markers are stored per file and per column mode.
const marksKey = () => `marks.${book.key}.${settings.pdfCols}`;

function loadMarks() { book.marks = store.load(marksKey(), []); drawMarks(); }
function drawMarks() {
  strip.querySelectorAll('.mark').forEach(m => m.remove());
  book.marks.sort((a, b) => a.km - b.km);
  book.points = book.marks.map(k => ({ m: k.km * 1000, y: book.view.posToY(k) }));
  book.points.forEach((p, i) => {
    const d = el('div', 'mark');
    d.style.top = p.y + 'px';
    d.append(el('b', '', book.marks[i].km.toFixed(2)));
    strip.append(d);
  });
  current = indexAt(trip.total);
  if (calibrating) calText();
  showLineTag();
}
function saveMarks() { store.save(marksKey(), book.marks); drawMarks(); }

function calText() {
  const n = book.marks.length;
  $('calText').textContent = n < 2
    ? `Tap the 0.00 note on the strip and enter its distance, then do the same further down (${n} of at least 2). Or let the app look for the distances.`
    : `${n} markers. Between markers the scroll is linear, so mark every note you want to be exact. Tap a marker to change it.`;
  $('btnCalClear').disabled = !n;
}
function setCalibrating(on) {
  calibrating = on;
  document.body.classList.toggle('calibrating', on);
  $('calBar').hidden = !on;
  if (on) { closeDialogs(); calText(); }
}

let editing = null;                       // {pos, old: marker being changed or null}
strip.addEventListener('click', e => {
  if (!calibrating) return;
  const y = e.clientY - strip.getBoundingClientRect().top;
  const i = book.points.findIndex(p => Math.abs(p.y - y) < 20);
  const old = i >= 0 ? book.marks[i] : null;
  editing = { pos: old || book.view.yToPos(y), old };
  const guess = old ? old.km : !book.marks.length ? 0 : book.points.length > 1 ? Math.max(0, mFor(y) / 1000) : null;
  $('markInput').value = guess === null ? '' : guess.toFixed(2);
  $('markError').textContent = '';
  $('btnMarkDelete').hidden = !old;
  $('markDialog').showModal();
  $('markInput').select();
});
$('markForm').addEventListener('submit', e => {
  e.preventDefault();
  const m = readKm($('markInput'));
  if (m === null) { $('markError').textContent = 'Enter a distance such as 12.34'; return; }
  const { page, col, fy } = editing.pos, y = book.view.posToY(editing.pos);
  // Distances must grow down the strip, or the mapping makes no sense.
  const others = book.points.filter((p, i) => book.marks[i] !== editing.old);
  const above = others.filter(p => p.y <= y).pop(), below = others.find(p => p.y > y);
  if ((above && m <= above.m) || (below && m >= below.m)) {
    $('markError').textContent = 'Here the distance must be ' + [above && `more than ${km(above.m)}`, below && `less than ${km(below.m)}`].filter(Boolean).join(' and ') + '.';
    return;
  }
  book.marks = book.marks.filter(k => k !== editing.old);
  book.marks.push({ page, col, fy, km: m / 1000 });
  saveMarks();
  $('markDialog').close();
});
$('btnMarkDelete').onclick = () => { book.marks = book.marks.filter(k => k !== editing.old); saveMarks(); $('markDialog').close(); };
$('btnCalClear').onclick = () => { if (confirm('Delete all markers of this PDF?')) { book.marks = []; saveMarks(); } };
$('btnCalDone').onclick = () => {
  setCalibrating(false); setFollow(true); jumpToLive();
  if (book.points.length < 2) toast('Fewer than 2 markers: the strip will not scroll by itself. Menu > Calibrate distances.', { ms: 6000 });
};
$('btnCalAuto').onclick = async () => {
  if (book.marks.length && !confirm('Replace the current markers?')) return;
  const b = book, cols = settings.pdfCols;
  $('btnCalAuto').disabled = true;
  try {
    const found = await b.view.detectDistances((i, n) => toast(`Reading page ${i} of ${n}`, { ms: 0 }));
    if (book !== b || settings.pdfCols !== cols) return;
    if (!found.length) return toast('No readable distances: this PDF is a scan or uses unreadable fonts. Place the markers by hand.', { bad: true, ms: 8000 });
    b.marks = found; saveMarks();
    toast(`${found.length} distances found, ${found[0].km.toFixed(2)} to ${found[found.length - 1].km.toFixed(2)} km. Scroll down and check the blue markers.`, { ms: 8000 });
  } catch (e) { console.error(e); toast('Auto-detect failed: ' + e.message, { bad: true }); }
  finally { $('btnCalAuto').disabled = false; }
};

/* ============================= Inspector ============================= */

function showInspector() {
  closeDialogs();
  const r = lastReport;
  if (!r) return toast('The inspector works on .rdbk, JSON, XML and GPX files.');
  $('insError').textContent = r.error || '';
  $('btnForce').hidden = !r.canForce;
  const body = $('insBody');
  body.replaceChildren(el('p', '', `${r.name}, ${r.size.toLocaleString()} bytes, ${r.container.toUpperCase()}` + (r.format ? `. Read as: ${r.format}.` : '.')));
  if (r.detected) body.append(el('h3', '', 'Matched fields'), el('pre', '', JSON.stringify(r.detected, null, 2)));
  if (r.outline) body.append(el('h3', '', 'Structure of ' + r.chosen), el('pre', '', r.outline));
  body.append(el('h3', '', `Contents (${r.entries.length})`));
  for (const f of r.entries.slice(0, 200)) {
    const label = f.name + (f.size ? `, ${f.size.toLocaleString()} bytes` : '');
    if (!f.preview) { body.append(el('p', 'small', label)); continue; }
    const d = el('details'); d.append(el('summary', '', label), el('pre', '', f.preview)); body.append(d);
  }
  $('inspector').showModal();
}
$('btnForce').onclick = () => { $('inspector').close(); openBuffer(lastFile.name, lastFile.buffer, { force: true }); };
$('btnCopyReport').onclick = async () => {
  try { await navigator.clipboard.writeText(JSON.stringify(lastReport, null, 2)); $('btnCopyReport').textContent = 'Copied'; }
  catch { $('btnCopyReport').textContent = 'Copying is blocked here'; }
  setTimeout(() => { $('btnCopyReport').textContent = 'Copy report'; }, 2000);
};

/* ========================== Screen wake lock ========================= */

let wake = null, wakePending = false;
async function requestWake() {
  if (!settings.wakeLock || wake || wakePending || document.hidden || !(book || gps.watch !== null)) return showWake();
  if (!navigator.wakeLock) return showWake();
  wakePending = true;
  try {
    wake = await navigator.wakeLock.request('screen');
    wake.addEventListener('release', () => { wake = null; showWake(); });
    if (!settings.wakeLock) wake.release();
  } catch { /* low battery or no user gesture yet: retried on the next touch */ }
  wakePending = false;
  showWake();
}
function showWake() {
  $('wakeInfo').textContent = !settings.wakeLock ? '' : wake ? 'The screen will stay on.'
    : navigator.wakeLock ? (book ? 'Refused by the phone for now (battery saver?). It is retried at every touch.' : 'Starts as soon as a roadbook is open.')
    : 'Not supported here. Set the auto-lock of the phone to "Never" while you ride.';
}
document.addEventListener('pointerup', () => requestWake());
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return saveTrip();
  requestWake();                                       // the system drops the lock in the background
  if (gps.watch !== null) watchPosition();             // iOS may have frozen the old watch
});
window.addEventListener('pagehide', saveTrip);

/* ======================= Menu, buttons, remotes ====================== */

function closeDialogs() { document.querySelectorAll('dialog[open]').forEach(d => d.close()); }
document.querySelectorAll('[data-close]').forEach(b => { b.onclick = () => b.closest('dialog').close(); });
// A tap on the dark area around a dialog closes it.
document.querySelectorAll('dialog').forEach(d => d.addEventListener('click', e => {
  if (e.target !== d) return;
  const r = d.getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) d.close();
}));

const actions = {
  open: () => $('file').click(),
  demo: () => openDemo(),
  sim: enterSim,
  inspect: showInspector,
  calibrate: () => { if (sim.on) exitSim(); setCalibrating(true); },
};
document.querySelectorAll('[data-act]').forEach(b => { b.onclick = () => actions[b.dataset.act](); });
$('file').onchange = async e => {
  const f = e.target.files[0];
  e.target.value = '';                                 // the same file can be chosen again
  if (!f) return;
  closeDialogs();
  try { await openBuffer(f.name, await f.arrayBuffer()); }
  catch (err) { toast('The file could not be read: ' + err.message, { bad: true }); }
};

$('btnMenu').onclick = () => {
  $('bookInfo').textContent = !book ? 'No roadbook open.' : book.type === 'pdf'
    ? `${book.name}: PDF, ${book.view.pages.length} pages, ${book.marks.length} markers`
    : `${book.model.title}${book.model.author ? ' by ' + book.model.author : ''}: ${book.model.waypoints.length} notes, ${km(book.points[book.points.length - 1].m)} km, ${book.model.format}`;
  $('pdfOptions').hidden = book?.type !== 'pdf';
  $('btnInspect').disabled = !lastReport;
  showWake();
  $('menu').showModal();
};
$('btnTrip').onclick = $('btnReset').onclick = () => { $('tripInput').value = km(trip.total); $('tripDialog').showModal(); };
$('btnTripZero').onclick = () => { resetTrip(); $('tripDialog').close(); };
$('tripForm').addEventListener('submit', e => {
  const m = readKm($('tripInput'));
  if (m === null) { e.preventDefault(); $('tripInput').select(); return; }
  setTotal(m); setFollow(true); saveTrip();
});
$('btnPartial').onclick = () => { trip.base = trip.total; afterTripChange(); saveTrip(); };
$('btnFollow').onclick = () => setFollow(!follow);
$('btnGps').onclick = () => gps.watch === null ? startGps() : stopGps();
$('btnNext').onclick = () => snap(1);
$('btnPrev').onclick = () => snap(-1);
$('btnSimPlay').onclick = () => playSim(!sim.playing);
$('btnSimExit').onclick = () => exitSim();

// Trip buttons: act on touch (not on release) and repeat while held.
document.querySelectorAll('[data-adj]').forEach(b => {
  const step = +b.dataset.adj; let timer;
  const stop = () => clearTimeout(timer);
  b.addEventListener('pointerdown', e => {
    if (e.button) return;
    adjust(step); stop();
    const again = () => { adjust(step); timer = setTimeout(again, 120); };
    timer = setTimeout(again, 500);
  });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) b.addEventListener(ev, stop);
  b.addEventListener('click', e => { if (e.detail === 0) adjust(step); });          // keyboard / screen reader
  b.addEventListener('contextmenu', e => e.preventDefault());
});

const keyActions = {
  plus: () => adjust(10), minus: () => adjust(-10), plusBig: () => adjust(100), minusBig: () => adjust(-100),
  next: () => snap(1), prev: () => snap(-1),
  space: () => sim.on ? playSim(!sim.playing) : setFollow(!follow),
  gps: () => $('btnGps').click(),
};
document.addEventListener('keydown', e => {
  $('lastKey').textContent = `${e.key === ' ' ? 'Space' : e.key} (${e.code || 'no code'})`;
  const action = KEYMAP[e.key];
  if (!action || e.ctrlKey || e.metaKey || e.altKey) return;
  if (document.querySelector('dialog[open]') || calibrating || e.target.matches?.('input')) return;
  if (action === 'space' && (e.repeat || e.target.matches?.('button:focus-visible'))) return;
  e.preventDefault();
  keyActions[action]();
});
// Do not leave the focus on a tapped button: a remote's Space would press it again.
document.addEventListener('click', e => { if (e.detail > 0) e.target.closest?.('button')?.blur(); });

/* ============================== Settings ============================= */

function applySettings() {
  document.documentElement.dataset.theme = settings.dark ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]').content = settings.dark ? '#000000' : '#ffffff';
  $('optDark').checked = settings.dark;
  $('optWake').checked = settings.wakeLock;
  $('optCols').checked = settings.pdfCols === 2;
  $('optCrop').checked = settings.cropOn;
  $('cropSliders').hidden = !settings.cropOn;
  $('optLine').value = settings.linePct; $('outLine').textContent = settings.linePct + '%';
  $('optMove').value = settings.minMove; $('outMove').textContent = settings.minMove + ' m';
  $('optAcc').value = settings.maxAccuracy; $('outAcc').textContent = settings.maxAccuracy + ' m';
  $('simSpeed').value = settings.simSpeed; $('simOut').textContent = settings.simSpeed + ' km/h';
  document.querySelectorAll('[data-crop]').forEach(i => { i.value = settings.crop[i.dataset.crop]; i.nextElementSibling.textContent = i.value + '%'; });
}
function setting(id, event, change) {
  $(id).addEventListener(event, e => { change(e.target); saveSettings(); applySettings(); });
}
setting('optDark', 'change', t => { settings.dark = t.checked; });
setting('optWake', 'change', t => { settings.wakeLock = t.checked; if (t.checked) requestWake(); else wake?.release(); showWake(); });
setting('optLine', 'input', t => { settings.linePct = +t.value; relayout(); });
setting('optMove', 'input', t => { settings.minMove = +t.value; if (gps.filter) gps.filter.minMove = +t.value; });
setting('optAcc', 'input', t => { settings.maxAccuracy = +t.value; if (gps.filter) gps.filter.maxAccuracy = +t.value; });
setting('simSpeed', 'input', t => { settings.simSpeed = +t.value; if (sim.playing) $('hSpeed').textContent = t.value; });
setting('optCols', 'change', t => {
  settings.pdfCols = t.checked ? 2 : 1; relayout();
  if (book.marks.length < 2) setCalibrating(true);
});
setting('optCrop', 'change', t => { settings.cropOn = t.checked; relayout(); });
document.querySelectorAll('[data-crop]').forEach(i => i.addEventListener('input', () => {
  settings.crop[i.dataset.crop] = +i.value; saveSettings(); applySettings(); relayout();
}));

/* =============================== Start =============================== */

applySettings();
setFollow(true);
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('sw.js').catch(e => console.warn('No offline mode:', e));
}
(async () => {
  const last = await store.loadFile();
  if (last?.demo) await openDemo({ restore: true });
  else if (last?.buffer) await openBuffer(last.name, last.buffer, { restore: true, force: last.force });
  if (!book) { $('welcome').hidden = false; }
})();
