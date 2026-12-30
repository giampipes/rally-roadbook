/* =====================================================================
 * app.js - user interface and auto-scroll.
 * Where you are in the roadbook is decided by trackingEngine.js; this file
 * draws it. All distances are kept in metres; the screen shows km.
 * ===================================================================== */

import { CDN, DEFAULT_SETTINGS, KEYMAP, VERSION } from './config.js';
import { interpolate } from './geo.js';
import { TrackingEngine, TRACKING_CONFIG, TRACKING_PRESETS } from './trackingEngine.js';
import { StripPosition, noteAtLine } from './strip.js';
import { GpxEngine, GPX_CONFIG, parseGpx } from './gpxEngine.js';
import { RouteSimulator } from './simulator.js';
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
settings.tracking = { ...settings.tracking };
settings.gpx = { ...settings.gpx };

let book = null;                        // {type:'wp'|'pdf', name, key, points:[{m,y}], ...}
let follow = true;                      // strip follows your position
let calibrating = false;
let sim = null;                         // RouteSimulator while sim mode is on
let simStash = null;                    // your real trip, restored after sim mode
let gpsOn = false;
let gpxFile = null;                     // {name, text} of the GPX track in use
let pendingGpx = null;                  // chosen together with a file that ended in the inspector
let saved = null;                       // what is stored for the next start: {name, buffer, force} or {demo}, plus gpx
let lastReport = null, lastFile = null;

const scroller = $('scroller'), strip = $('strip');

const trackingConfig = () => ({ ...TRACKING_CONFIG, ...TRACKING_PRESETS[settings.vehicle], ...settings.tracking });
let ready = false;                      // set once this file has been read to the end
const engine = new TrackingEngine({ config: trackingConfig(), onChange: () => { if (ready) render(); }, onEvent: e => onEngineEvent(e) });
engine.setPreferredMode(settings.trackingMode);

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
    remember(opts.demo ? { demo: true } : lastFile);
    return true;
  } catch (e) {
    if (token !== openToken) return;
    console.error(e);
    const why = e.name === 'PasswordException' ? 'it is password protected.' : e.message;
    toast(`Could not open ${name}: ${why}`, { bad: true, ms: 9000 });
  }
}

async function openDemo(opts = {}) {
  if (!opts.restore) gpxFile = null;
  await openBuffer('Demo roadbook.rdbk', new TextEncoder().encode(JSON.stringify(demoRoadbook())).buffer, { ...opts, restore: true, demo: true, fresh: !opts.restore });
}

/** Keep roadbook and GPX together for the next start. */
function remember(file) { saved = { ...file, gpx: gpxFile }; store.saveFile(saved); }

/**
 * Files from the picker: a roadbook, a GPX track, or both at once.
 * A GPX counts as a track, except an OpenRally file chosen on its own:
 * that one is a roadbook in GPX form.
 */
async function openFiles(files, { track = false } = {}) {
  const list = await Promise.all([...files].map(async f => ({ name: f.name, buffer: await f.arrayBuffer() })));
  for (const f of list) {
    f.text = sniff(f.buffer) === 'xml' ? new TextDecoder().decode(f.buffer) : '';
    f.isGpx = /<gpx[\s>]/i.test(f.text);
    f.isBook = !track && (!f.isGpx || /openrally:distance|<distance[^>]*openrally/i.test(f.text));
  }
  const bookFile = list.find(f => f.isBook && !f.isGpx) || list.find(f => f.isBook);
  const gpx = list.find(f => f !== bookFile && f.isGpx);
  if (track && !gpx) return toast('This is not a GPX file.', { bad: true });
  if (bookFile) {
    const before = gpxFile;
    if (book) gpxFile = null;             // the old track belongs to the old roadbook; one opened first is kept
    if (!await openBuffer(bookFile.name, bookFile.buffer)) { gpxFile = before; pendingGpx = gpx ? { name: gpx.name, text: gpx.text } : null; return; }
  }
  if (gpx) attachGpx({ name: gpx.name, text: gpx.text });
  const unused = list.filter(f => f !== bookFile && f !== gpx).map(f => f.name);
  if (unused.length) toast(`Not used: ${unused.join(', ')}. Choose one roadbook and one GPX track.`, { ms: 6000 });
}

/** Use a GPX track with the open roadbook, or keep it for the next one. */
function attachGpx(file, { quiet = false } = {}) {
  let parsed, gpx;
  try { parsed = parseGpx(file.text); gpx = new GpxEngine(parsed.points, settings.gpx); }
  catch (e) { return toast(`${file.name}: ${e.message}`, { bad: true, ms: 7000 }); }
  if (sim) exitSim(true);
  gpxFile = file;
  engine.setGpx(gpx);
  if (!book) return toast('GPX track loaded. Now open the roadbook that belongs to it.', { ms: 6000 });
  if (quiet) return;
  remember(saved); saveTrip();
  const diff = engine.lengthDifference, off = diff !== null && Math.abs(diff) > engine.config.syncMaxDifference;
  toast([`GPX track: ${km(gpx.length)} km, ${gpx.points.length} points.`, ...parsed.warnings,
    engine.pinned ? 'The notes were found on the track.'
      : off ? `The roadbook has ${km(engine.roadLength)} km. Do these files belong together?`
      : diff !== null && Math.abs(diff) >= 0.003 && !engine.config.syncLength ? `The roadbook has ${km(engine.roadLength)} km: consider Sync Length in the menu.` : '',
  ].join(' '), { ms: 7000, bad: off && !engine.pinned });
}
function removeGpx() {
  if (sim) exitSim(true);
  gpxFile = null;
  engine.setGpx(null);
  if (book) { remember(saved); saveTrip(); }
  closeDialogs(); toast('GPX track removed.');
}

function showBook(next, opts) {
  if (sim) exitSim(true);
  opening = true;
  setCalibrating(false);
  book?.view?.destroy();
  book = next;
  hideUndo();
  strip.replaceChildren(); strip.style.height = '';
  $('welcome').hidden = true; $('line').hidden = false;
  hideToast(); closeDialogs();
  if (book.type === 'wp') renderWaypoints(book.model);
  engine.setGpx(null);                    // never mix the old track with the new roadbook
  if (book.type === 'wp') engine.setRoute({ points: book.model.waypoints, track: book.model.track });
  setFollow(true);
  relayout(true);                         // for a PDF this also hands its markers to the engine
  if (gpxFile) attachGpx(gpxFile, { quiet: true });
  if (opts.restore && !opts.fresh) engine.restore(store.load('trip'));
  else engine.resetTrip();
  opening = false;
  saveTrip();
  jumpToLive();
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
  const H = scroller.clientHeight, lineY = Math.round(H * settings.lineTopPct / 100);
  // Room above and below, so that any distance can reach the reading line.
  $('roomAbove').style.height = lineY + 'px';
  $('roomBelow').style.height = H - lineY + 'px';
  $('line').style.top = scroller.offsetTop + lineY + 'px';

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
    // A note is at the line when its top edge is. Like offsetTop, but not rounded.
    const top = strip.getBoundingClientRect().top;
    book.points = book.model.waypoints.map(w => ({ m: w.m, y: w.row.getBoundingClientRect().top - top }));
  }
  if (follow) jumpToLive();
  updatePdf(true);
}

/**
 * Strip pixel for a distance, or null when a PDF is not calibrated: linear
 * between the top edges of two notes, top_i + progress * (top_i+1 - top_i).
 */
function yFor(m) {
  if (!book || !book.points.length) return null;
  if (book.type === 'wp') return interpolate(book.points, m);
  if (book.points.length < 2) return null;
  return Math.max(0, Math.min(book.view.height, interpolate(book.points, m, true)));
}
/** Distance for a strip pixel (used by the preview and the simulator). */
function mFor(y) {
  if (!book || book.points.length < 2) return null;
  return interpolate(book.points.map(p => ({ m: p.y, y: p.m })), y, book.type === 'pdf');
}
new ResizeObserver(() => relayout()).observe(scroller);
new ResizeObserver(() => { if (book?.type === 'wp') relayout(); }).observe(strip);

/* ============================ Auto-scroll ============================ */

let scrollPos = 0, pull = 0, frameId = 0, lastT = 0;      // pull = speed of the correction, px/s

const live = new StripPosition(engine);

/** The distance that is at the line on the screen, also while the strip is still gliding there. */
function shownPosition() {
  const m = follow && !calibrating ? mFor(scrollPos) : null;
  return m === null || engine.points.length < 2 ? live.at() : m;
}

function jumpToLive() {
  const y = yFor(live.at());
  if (y !== null) { scrollPos = y; pull = 0; scroller.scrollTop = y; }
}
function kick() { if (!frameId) { lastT = performance.now(); frameId = requestAnimationFrame(frame); } }

/** Runs only while something moves, to spare the battery. */
function frame(t) {
  // frameId stays set until the end, so that kick() cannot start a second loop.
  const now = performance.now(), dt = Math.min(0.25, Math.max(0, (t - lastT) / 1000));
  lastT = t;
  let busy = false;
  const y = follow && !calibrating ? yFor(live.at(now)) : null;
  if (y !== null) {
    // GPS arrives about once a second. The engine extends the position with your
    // speed in between: that motion is taken over in full, so that the strip does
    // not lag and a top edge meets the line on time. Corrections and the buttons
    // start and stop softly (a critically damped spring), without overshooting.
    scrollPos += y - yFor(live.at(now - dt * 1000));
    const k = 4.7 / settings.glideSeconds, off = scrollPos - y, step = (pull + k * off) * dt, fade = Math.exp(-k * dt);
    pull = (pull - k * step) * fade;
    scrollPos = y + (off + step) * fade;
    if (Math.abs(y - scrollPos) < 0.4 && Math.abs(pull) < 2) { scrollPos = y; pull = 0; } else busy = true;
    scroller.scrollTop = scrollPos;
    showNote();
    busy ||= engine.isGliding(now);
  }
  frameId = busy ? requestAnimationFrame(frame) : 0;
}

let pdfY = -1e9;
function updatePdf(force) {
  if (book?.type !== 'pdf') return;
  const y = scroller.scrollTop, H = scroller.clientHeight;
  if (force || Math.abs(y - pdfY) > H / 4) { pdfY = y; book.view.update(y - H * settings.lineTopPct / 100, H); }
}
scroller.addEventListener('scroll', () => {
  updatePdf();
  if (!follow) { showLineTag(); extendLock(); }           // still moving under your finger or by momentum
}, { passive: true });

/* The strip stops following in two ways: for good with the Lock button, or
 * for a few seconds when you drag it to read ahead. */
let lockUntil = Infinity, touching = false;
const extendLock = () => { if (lockUntil !== Infinity) lockUntil = Date.now() + engine.config.scrollLockSeconds * 1000; };

function setFollow(on, { brief = false } = {}) {
  if (on && !follow) {
    scroller.style.overflowY = 'hidden';                 // stops leftover momentum on iOS
    requestAnimationFrame(() => { scroller.style.overflowY = ''; });
    scrollPos = scroller.scrollTop; pull = 0;
  }
  follow = on;
  lockUntil = brief ? 0 : Infinity;
  if (!on) extendLock();
  const b = $('btnFollow');
  b.innerHTML = on ? 'Lock<small>scroll</small>' : 'Live<small>follow</small>';
  b.classList.toggle('on', !on);
  $('line').classList.toggle('preview', !on);
  showResume();
  if (ready) render();
}
function showResume() {
  $('btnResume').hidden = follow || calibrating || !book;
  $('btnResume').textContent = (engine.running || sim ? 'Resume Live GPS' : 'Back to my position') +
    (lockUntil === Infinity ? '' : ` (${Math.max(1, Math.ceil((lockUntil - Date.now()) / 1000))})`);
}
setInterval(() => {
  if (follow) return;
  if (touching) extendLock();
  if (Date.now() >= lockUntil) setFollow(true); else showResume();
}, 250);

let touchY = null;
scroller.addEventListener('touchstart', e => { touchY = e.touches[0].clientY; touching = true; }, { passive: true });
for (const ev of ['touchend', 'touchcancel']) scroller.addEventListener(ev, () => { touching = false; }, { passive: true });
scroller.addEventListener('touchmove', e => {
  if (follow && !calibrating && book && touchY !== null && Math.abs(e.touches[0].clientY - touchY) > 14) setFollow(false, { brief: true });
}, { passive: true });
scroller.addEventListener('wheel', () => { if (follow && !calibrating && book) setFollow(false, { brief: true }); }, { passive: true });

/* ======================= Showing the engine state ===================== */

let savedAt = 0;
let opening = true;                     // do not overwrite the saved trip before it is restored
function saveTrip() { if (!sim && !opening) { store.save('trip', engine.snapshot()); savedAt = Date.now(); } }

let marked = '';
/** Trip and partial run on between two GPS fixes, like the strip: both reach 1.29 together. */
function showTrip() {
  const now = performance.now();
  const glide = engine.isGliding(now) ? engine.rawSpeed * Math.max(0, now - engine.updatedAt) / 1000 : 0;
  for (const [id, m] of [['hTotal', engine.total + glide], ['hPartial', engine.partial + glide]]) {
    if ($(id).textContent !== km(m)) $(id).textContent = km(m);
  }
}

/**
 * Red bar = the note to come. Green = its top edge has just met the line.
 * Called in every frame, so that it changes at that moment and not at the next GPS fix.
 */
function showNote() {
  showTrip();
  const { next, green } = noteAtLine(engine.points, shownPosition()), state = `${next} ${green}`;
  if (book?.type === 'wp' && state !== marked) {
    marked = state;
    book.model.waypoints.forEach((w, k) => {
      w.row.classList.toggle('past', k < next);
      w.row.classList.toggle('next', k === next && !green);
      w.row.classList.toggle('reached', k === next && green);
    });
  }
  $('stage').classList.toggle('at-note', !!book && green && follow);
  showLineTag(next, green);
}

/** Called by the engine whenever something changed. */
function render() {
  showGps();

  showNote();
  if (!engine.beforeSnap) hideUndo();                    // another correction was made meanwhile
  $('btnSnap').classList.toggle('idle', !book || !(engine.hasCoords || engine.gpx) || !engine.filter.last);
  $('pill').hidden = !book;
  $('pill').textContent = engine.source.label; $('pill').className = engine.source.state;
  showOffRoute(); showDebug();
  if (Date.now() - savedAt > 2000) saveTrip();
  kick();
}

/** Tag at the top of the strip: distance left to the next note, or the preview position. */
function showLineTag(next = 0, green = false) {
  let text = '';
  const note = book && engine.points[next];
  if (!follow) { const m = mFor(scroller.scrollTop); if (m !== null) text = `preview ${km(Math.max(0, m))}`; }
  else if (note && green) text = `at note ${next + 1}`;
  else if (note) text = `next in ${km(Math.max(0, note.m - shownPosition()))}`;
  if ($('lineTag').textContent !== text) $('lineTag').textContent = text;
}

function showGps() {
  const moving = gpsOn || sim, s = engine.smooth;
  $('hSpeed').textContent = moving && s.speed !== null ? Math.round(s.speed * 3.6) : '--';
  $('hCap').textContent = moving && s.heading !== null ? `${Math.round(s.heading) % 360}°` : '--';
  const lost = gpsOn && engine.lastFixAt && Date.now() - engine.lastFixAt > 6000;
  const weak = gpsOn && (lost || engine.signal === 'poor' || engine.signal === null);
  $('hGps').textContent = sim ? 'SIM' : !gpsOn ? 'GPS off' : lost ? 'no signal' : engine.signal === null ? 'waiting' : weak ? 'GPS weak' : 'GPS';
  $('hAcc').textContent = engine.accuracy === null || lost || !moving ? '--' : '±' + Math.round(engine.accuracy);
  $('gAcc').classList.toggle('weak', !!weak);
  if (lost) $('hSpeed').textContent = '--';
}

const meters = m => m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`;

function showOffRoute() {
  const o = engine.offRoute, box = $('offRoute');
  box.hidden = !o || calibrating;
  if (!o) return;
  $('offText').textContent = o.kind === 'gpx' ? `Off Track (${meters(o.meters)})`
    : o.kind === 'gpx-start' ? `The GPX track is ${meters(o.meters)} away`
    : o.kind === 'start' ? `First note is ${meters(o.meters)} away`
    : o.kind === 'missed' ? `Drift detected: note ${engine.active + 1} is overdue by ${meters(o.meters)}`
    : `Off route by ${meters(o.meters)}`;
}

const trimText = () => `${engine.trim + engine.shift < 0 ? '\u2212' : '+'}${km(Math.abs(engine.trim + engine.shift))}`;

function showDebug() {
  const on = (sim || settings.debug) && book && !calibrating, d = engine.distanceToActive, s = engine.smooth;
  $('debug').hidden = !on;
  if (!on) return;
  $('debug').textContent = [
    `Mode   ${engine.source.label}${engine.far || engine.gpxFar ? ' (route too far)' : ''}`,
    ...(engine.mode === 'gpx' ? [`Track  ${engine.gpx.matched === null ? '--' : engine.gpx.matchedKm.toFixed(3) + ' km'}  beside ${engine.gpx.cross === null ? '--' : Math.round(engine.gpx.cross) + ' m'}  trim ${trimText()}`] : []),
    `Next   ${engine.points.length ? `#${engine.active + 1} ${d === null ? '--' : Math.round(d) + ' m'} ${engine.phase}` : 'no waypoints'}`,
    `GPS    ${engine.accuracy === null ? '--' : '±' + Math.round(engine.accuracy) + ' m'} ${engine.signal ?? ''}`,
    `Speed  ${s.speed === null ? '--' : (s.speed * 3.6).toFixed(1)} km/h  CAP ${s.heading === null ? '--' : Math.round(s.heading) % 360 + '°'}`,
    `Last   ${engine.lastTrigger}`,
  ].join('\n');
}

function onEngineEvent(e) {
  if (e.type === 'mode') {
    toast(e.mode === 'trip' ? `This route is ${meters(e.meters)} away: following the tripmeter instead.`
      : e.mode === 'gpx' ? 'Following the GPX track.' : 'Following the coordinates of the notes.', { ms: 6000 });
  } else if (e.type === 'gap') {
    toast(`GPS was interrupted: ${km(e.meters)} km added in a straight line. Check your trip.`, { ms: 6000 });
  } else if (e.type === 'finish') toast('End of the roadbook.');
  else if (e.type === 'gps-error' && e.code === 1) {
    stopGps();
    toast('Location is blocked. Allow it (Precise) for this site or app in the phone settings, then press Start again.', { bad: true, ms: 10000 });
  }
  // Codes 2 and 3 (no position, timeout) need no action: the watch goes on.
}

/* ========================== Manual overrides ========================= */

const adjust = m => { engine.adjust(m); saveTrip(); };

/** Next (+1) / previous (-1) note or PDF marker. */
function snap(dir) {
  if (!engine.points.length) return toast(book ? 'Calibrate the PDF first.' : 'Open a roadbook first.');
  if (!engine.step(dir, { teleport: !!sim })) return toast(dir > 0 ? 'Last note reached.' : 'First note reached.');
  sim?.relocate();
  setFollow(true); saveTrip();
}
function resetTrip() {
  engine.resetTrip({ toStart: !!sim });
  sim?.relocate();
  setFollow(true); saveTrip();
}

let undoTimer;
/** The Snap button, the off-route message and the S key. */
function snapToClosest() {
  if (!book) return toast('Open a roadbook first.');
  const r = engine.snapToClosestWaypoint();
  if (!r.ok) {
    return toast({
      'no-coords': `This ${book.type === 'pdf' ? 'PDF' : 'roadbook'} has no coordinates, so your position cannot be matched to a note. Add its GPX track, or use the \u2212 and + buttons.`,
      'no-fix': sim ? 'The simulation has no position while it follows the tripmeter.' : gpsOn ? 'No good GPS position yet. Try again in a moment.' : 'No GPS position yet. Press Start GPS first.',
      'far': `The ${engine.gpx ? 'GPX track' : 'closest note'} is ${meters(r.meters ?? 0)} away. That is too far to snap to.`,
    }[r.reason], { ms: 5000 });
  }
  setFollow(true); saveTrip(); hideToast();
  $('undoText').textContent = r.gpx && r.index < 0 ? `Snapped to km ${km(engine.total)}` : `Snapped to note ${r.index + 1} (${meters(r.meters)} away)`;
  $('undoBar').hidden = false;
  clearTimeout(undoTimer);
  undoTimer = setTimeout(hideUndo, 4000);
}
function hideUndo() { clearTimeout(undoTimer); $('undoBar').hidden = true; }
$('btnSnap').onclick = $('btnNearest').onclick = snapToClosest;
$('btnUndo').onclick = () => {
  hideUndo();
  if (engine.undoSnap()) { setFollow(true); saveTrip(); toast(`Back at ${km(engine.total)} km.`, { ms: 2000 }); }
};
$('btnResume').onclick = () => setFollow(true);

/* ================================ GPS ================================ */

function startGps() {
  if (!window.isSecureContext) return toast('GPS needs an https:// address. See the README.', { bad: true, ms: 8000 });
  if (!navigator.geolocation) return toast('This browser has no geolocation.', { bad: true });
  if (sim) exitSim();
  gpsOn = true;
  engine.lastFixAt = 0;
  engine.start();
  $('btnGps').innerHTML = 'Stop<small>GPS</small>';
  $('btnGps').classList.replace('go', 'on');
  render();
  requestWake();
}
function stopGps() {
  engine.stop(); engine.beginSession();
  gpsOn = false;
  $('btnGps').innerHTML = 'Start<small>GPS</small>';
  $('btnGps').classList.replace('on', 'go');
  render(); saveTrip(); useNewVersion();
}
setInterval(() => { if (gpsOn) showGps(); }, 2000);         // notices when the signal is lost

/* ============================= Simulation ============================ */

function enterSim() {
  closeDialogs();
  if (!book) return toast('Open a roadbook or the demo first.');
  if (sim) return;
  if (calibrating) setCalibrating(false);
  if (gpsOn) stopGps();
  saveTrip();
  simStash = engine.snapshot();
  if (engine.preferred !== 'trip') engine.beginSession();
  sim = new RouteSimulator(engine, () => playSim(false));
  sim.kmh = settings.simSpeed;
  if (book.type === 'pdf') sim.limit = mFor(book.view.height) ?? Infinity;     // up to the end of the paper
  $('simBar').hidden = false;
  $('btnSimDetour').disabled = engine.mode === 'trip';
  setDetour(false);
  render();
  if (book.points.length < 2) toast('Calibrate the PDF to see it scroll.');
}
function exitSim(silent) {
  playSim(false);
  sim = null;
  $('simBar').hidden = true;
  engine.beginSession();
  engine.restore(simStash);
  render();
  if (!silent) toast(`Simulation ended. Trip back to ${km(engine.total)} km.`);
}
function playSim(on) {
  if (on && (engine.phase === 'finished' || (engine.points.length && engine.active === engine.points.length - 1 && engine.phase === 'reached'))) resetTrip();
  if (on) { setFollow(true); requestWake(); sim.play(); } else if (sim.playing) sim.pause();
  $('btnSimPlay').textContent = on ? 'Pause' : 'Play';
  $('btnSimPlay').classList.toggle('on', on);
}
function setDetour(on) {
  sim.detour = on;
  $('btnSimDetour').setAttribute('aria-pressed', on);
  $('btnSimDetour').classList.toggle('on', on);
}
$('btnSimDetour').onclick = () => setDetour(!sim.detour);

/* ========================== PDF calibration ========================== */

// Markers are stored per file and per column mode.
const marksKey = () => `marks.${book.key}.${settings.pdfCols}`;

function loadMarks() { book.marks = store.load(marksKey(), []); drawMarks(); alignOldMarks(); }

/** Markers of earlier versions sat somewhere inside the note: move them to its top edge, once. */
async function alignOldMarks() {
  if (!book.marks.some(k => !k.top)) return;
  const b = book, key = marksKey(), marks = b.marks;
  try {
    const moved = await b.view.toBoxTops(marks, (i, n) => { if (book === b) toast(`Aligning the markers, page ${i} of ${n}`, { ms: 0 }); });
    if (book !== b || b.marks !== marks || marksKey() !== key) return;    // changed meanwhile
    b.marks = moved.map(({ page, col, km, fy }) => ({ page, col, km, fy, top: 1 }));
    saveMarks(); relayout();
    toast('The markers now sit on the top edge of each note.', { ms: 4000 });
  } catch (e) { console.error(e); if (book === b) hideToast(); }
}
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
  // Tell the engine, but only about new distances: a mere resize must not disturb it.
  const now = book.points.map(p => p.m).join();
  if (book.sent !== now) { book.sent = now; engine.setRoute({ points: book.points.map(p => ({ m: p.m })) }); }
  if (calibrating) calText();
}
function saveMarks() { store.save(marksKey(), book.marks); drawMarks(); }

function calText() {
  const n = book.marks.length;
  $('calText').textContent = n < 2
    ? `Tap the 0.00 note and enter its distance, then do the same further down (${n} of at least 2). The marker goes to the top edge of the note. Or let the app look for the distances.`
    : `${n} markers. Between markers the scroll is linear, so mark every note you want to be exact. Tap a marker to change it.`;
  $('btnCalClear').disabled = !n;
}
function setCalibrating(on) {
  calibrating = on;
  document.body.classList.toggle('calibrating', on);
  $('calBar').hidden = !on;
  showResume(); showDebug(); showOffRoute();
  if (on) { closeDialogs(); calText(); }
}

let editing = null;                       // {pos, old: marker being changed or null}
strip.addEventListener('click', async e => {
  if (!calibrating || $('markDialog').open) return;
  const b = book, tapped = e.clientY - strip.getBoundingClientRect().top, spot = b.view.yToPos(tapped);
  const markAt = (y, tolerance) => b.marks[b.points.findIndex(p => Math.abs(p.y - y) < tolerance)] || null;
  let old = markAt(tapped, 20), edge = null;
  if (!old) {
    const fy = await b.view.boxTop(spot).catch(() => null);
    if (book !== b || !calibrating || $('markDialog').open) return;
    if (fy !== null) { edge = { ...spot, fy }; old = markAt(b.view.posToY(edge), 3); }
  }
  editing = { pos: old || edge || spot, old, edge, spot };
  const y = b.view.posToY(editing.pos);
  $('markEdge').checked = true;
  $('markEdgeRow').hidden = !!old || !edge;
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
  if (editing.edge && !editing.old) editing.pos = $('markEdge').checked ? editing.edge : editing.spot;
  const { page, col, fy } = editing.pos, y = book.view.posToY(editing.pos);
  // Distances must grow down the strip, or the mapping makes no sense.
  const others = book.points.filter((p, i) => book.marks[i] !== editing.old);
  const above = others.filter(p => p.y <= y).pop(), below = others.find(p => p.y > y);
  if ((above && m <= above.m) || (below && m >= below.m)) {
    $('markError').textContent = 'Here the distance must be ' + [above && `more than ${km(above.m)}`, below && `less than ${km(below.m)}`].filter(Boolean).join(' and ') + '.';
    return;
  }
  book.marks = book.marks.filter(k => k !== editing.old);
  book.marks.push({ page, col, fy, km: m / 1000, top: 1 });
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
$('btnForce').onclick = () => { $('inspector').close(); gpxFile = pendingGpx; openBuffer(lastFile.name, lastFile.buffer, { force: true }); };
$('btnCopyReport').onclick = async () => {
  try { await navigator.clipboard.writeText(JSON.stringify(lastReport, null, 2)); $('btnCopyReport').textContent = 'Copied'; }
  catch { $('btnCopyReport').textContent = 'Copying is blocked here'; }
  setTimeout(() => { $('btnCopyReport').textContent = 'Copy report'; }, 2000);
};

/* ========================== Screen wake lock ========================= */

let wake = null, wakePending = false;
async function requestWake() {
  if (!settings.wakeLock || wake || wakePending || document.hidden || !(book || gpsOn)) return showWake();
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
let newVersion = false, started = false;
/** Start a downloaded update, but never during a ride or while you are typing. */
function useNewVersion() {
  if (!newVersion || !started) return;
  if (gpsOn || sim || calibrating || document.querySelector('dialog[open]')) return;
  newVersion = false; saveTrip(); location.reload();
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return saveTrip();
  useNewVersion();
  requestWake();                                       // the system drops the lock in the background
  if (gpsOn) engine.resume();                          // iOS may have frozen the old watch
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
  addGpx: () => $('fileGpx').click(),
  removeGpx,
  inspect: showInspector,
  calibrate: () => { if (sim) exitSim(); setCalibrating(true); },
};
document.querySelectorAll('[data-act]').forEach(b => { b.onclick = () => actions[b.dataset.act](); });
$('file').onchange = $('fileGpx').onchange = async e => {
  const files = [...e.target.files];
  e.target.value = '';                                 // the same file can be chosen again
  if (!files.length) return;
  closeDialogs();
  try { await openFiles(files, { track: e.target.id === 'fileGpx' }); }
  catch (err) { toast('The file could not be read: ' + err.message, { bad: true }); }
};

$('btnMenu').onclick = () => {
  $('bookInfo').textContent = !book ? 'No roadbook open.' : book.type === 'pdf'
    ? `${book.name}: PDF, ${book.view.pages.length} pages, ${book.marks.length} markers`
    : `${book.model.title}${book.model.author ? ' by ' + book.model.author : ''}: ${book.model.waypoints.length} notes, ${km(book.points[book.points.length - 1].m)} km, ${book.model.format}`;
  $('pdfOptions').hidden = book?.type !== 'pdf';
  $('btnInspect').disabled = !lastReport;
  showWake(); showMode(); showGpxMenu();
  $('menu').showModal();
};
$('btnTrip').onclick = $('btnReset').onclick = () => { $('tripInput').value = km(engine.total); $('tripDialog').showModal(); };
$('btnTripZero').onclick = () => { resetTrip(); $('tripDialog').close(); };
$('tripForm').addEventListener('submit', e => {
  const m = readKm($('tripInput'));
  if (m === null) { e.preventDefault(); $('tripInput').select(); return; }
  engine.setTotal(m); setFollow(true); saveTrip();
});
$('btnPartial').onclick = () => { engine.resetPartial(); saveTrip(); };
$('btnFollow').onclick = () => setFollow(!follow);
$('btnGps').onclick = () => gpsOn ? stopGps() : startGps();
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
  next: () => snap(1), prev: () => snap(-1), snap: snapToClosest,
  space: () => sim ? playSim(!sim.playing) : setFollow(!follow),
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
  $('optLine').value = settings.lineTopPct; $('outLine').textContent = settings.lineTopPct ? settings.lineTopPct + '%' : 'top';
  $('optMode').value = settings.trackingMode;
  $('optVehicle').value = settings.vehicle;
  $('optDebug').checked = settings.debug;
  $('optOffTrack').value = settings.gpx.offTrackThresholdMeters ?? GPX_CONFIG.offTrackThresholdMeters; $('outOffTrack').textContent = $('optOffTrack').value + ' m';
  const c = trackingConfig();
  document.querySelectorAll('[data-track]').forEach(i => {
    if (i.type === 'checkbox') i.checked = c[i.dataset.track];
    else { i.value = c[i.dataset.track]; i.nextElementSibling.textContent = i.value + ' m'; }
  });
  $('simSpeed').value = settings.simSpeed; $('simOut').textContent = settings.simSpeed + ' km/h';
  document.querySelectorAll('[data-crop]').forEach(i => { i.value = settings.crop[i.dataset.crop]; i.nextElementSibling.textContent = i.value + '%'; });
}
function setting(id, event, change) {
  $(id).addEventListener(event, e => { change(e.target); saveSettings(); applySettings(); });
}
setting('optDark', 'change', t => { settings.dark = t.checked; });
setting('optWake', 'change', t => { settings.wakeLock = t.checked; if (t.checked) requestWake(); else wake?.release(); showWake(); });
setting('optLine', 'input', t => { settings.lineTopPct = +t.value; relayout(); });
setting('optMode', 'change', t => { settings.trackingMode = t.value; engine.setPreferredMode(t.value); showMode(); });
setting('optDebug', 'change', t => { settings.debug = t.checked; showDebug(); });
setting('optVehicle', 'change', t => {
  settings.vehicle = t.value;
  // A preset replaces your own slider values, but not the on/off choices.
  if (t.value !== 'custom') for (const k of Object.keys(TRACKING_PRESETS.car)) delete settings.tracking[k];
  engine.configure(trackingConfig());
});
document.querySelectorAll('[data-track]').forEach(i => i.addEventListener('input', () => {
  const key = i.dataset.track, slider = i.type !== 'checkbox';
  if (slider) {
    // Moving a slider keeps the other preset values and turns the choice into "Custom".
    const c = trackingConfig();
    for (const k of Object.keys(TRACKING_PRESETS.car)) settings.tracking[k] = c[k];
    settings.vehicle = 'custom';
  }
  settings.tracking[key] = slider ? +i.value : i.checked;
  engine.configure(trackingConfig()); saveSettings(); applySettings();
}));
setting('simSpeed', 'input', t => { settings.simSpeed = +t.value; if (sim) sim.kmh = +t.value; });
function showGpxMenu() {
  const g = engine.gpx, diff = engine.lengthDifference;
  $('gpxInfo').textContent = g ? `${gpxFile.name}: ${km(g.length)} km` : 'Add the GPX track of this roadbook to follow it exactly, also with a PDF.';
  $('btnGpxAdd').textContent = g ? 'Replace GPX' : 'Add GPX';
  $('btnGpxRemove').disabled = !g;
  $('gpxTools').hidden = !g;
  if (!g) return;
  $('optSync').disabled = !engine.canSyncLength;
  $('syncInfo').textContent = engine.pinned ? 'Not needed: every note is pinned to its place on the track by its coordinates.'
    : diff === null ? 'Calibrate the PDF first, so that the app knows its length.'
    : `GPX ${km(g.length)} km, roadbook ${km(engine.roadLength)} km (${diff < 0 ? '\u2212' : '+'}${Math.abs(diff * 100).toFixed(1)}%). ` +
      (engine.canSyncLength ? 'Stretches the track to the length of the roadbook.' : 'Too different to stretch. For a PDF, place the last marker at the finish.');
  $('trimInfo').textContent = `Trim ${trimText()} km`;
  $('btnTrim').disabled = !engine.trim && !engine.shift;
}
$('btnTrim').onclick = () => { engine.clearTrim(); saveTrip(); showGpxMenu(); };
setting('optOffTrack', 'input', t => { settings.gpx.offTrackThresholdMeters = +t.value; if (engine.gpx) engine.gpx.config.offTrackThresholdMeters = +t.value; });

function showMode() {
  $('modeInfo').textContent = !book ? '' : engine.mode === 'gpx' ? 'Matching your position with the GPX track.' : engine.mode === 'coord'
    ? 'Matching your position with the coordinates of the notes' + (engine.track ? ' and the track.' : '.')
    : 'Matching the trip distance' + (engine.hasCoords ? (engine.far ? ', because you are far from this route.' : '.') : ': this roadbook has no coordinates.');
}
setting('optCols', 'change', t => {
  settings.pdfCols = t.checked ? 2 : 1; relayout();
  if (book.marks.length < 2) setCalibrating(true);
});
setting('optCrop', 'change', t => { settings.cropOn = t.checked; relayout(); });
document.querySelectorAll('[data-crop]').forEach(i => i.addEventListener('input', () => {
  settings.crop[i.dataset.crop] = +i.value; saveSettings(); applySettings(); relayout();
}));

/* =============================== Start =============================== */

ready = true;
applySettings();
setFollow(true);
render();
$('version').textContent = `Version ${VERSION}`;
if ('serviceWorker' in navigator && window.isSecureContext) {
  const sw = navigator.serviceWorker, updating = !!sw.controller;       // no controller = very first visit
  sw.register('sw.js').then(reg => {
    // An installed app can stay in memory for days, so also look when it comes back to the screen.
    let looked = Date.now();
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && Date.now() - looked > 600000) { looked = Date.now(); reg.update().catch(() => {}); }
    });
  }).catch(e => console.warn('No offline mode:', e));
  sw.addEventListener('controllerchange', () => { newVersion = updating; useNewVersion(); });
}
(async () => {
  const last = await store.loadFile();
  gpxFile = last?.gpx || null;
  if (last?.demo) await openDemo({ restore: true });
  else if (last?.buffer) await openBuffer(last.name, last.buffer, { restore: true, force: last.force });
  if (!book) { $('welcome').hidden = false; }
  started = true; useNewVersion();
})();
