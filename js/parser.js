/* =====================================================================
 * parser.js - turns a roadbook file into one simple internal model.
 *
 * Understands, in this order:
 *   1. .rdbk standard, version 1  (ZIP with roadbook.json, or that JSON
 *      on its own) - https://rdbk.app/standard/
 *   2. OpenRally GPX (XML)        - https://github.com/openrally/openrally
 *   3. Anything else that looks like a list of waypoints, in JSON or XML,
 *      zipped or not: best effort, driven by the ALIASES table below.
 *
 * If a file is not understood, extend ALIASES (or add a parser to
 * `parseDocument`). The in-app "Inspect file" screen shows you the names
 * your file really uses.
 *
 * Internal model:
 *   { title, author, format, warnings[], waypoints: [ {
 *       num, m, partialM,            metres from start / from previous note
 *       cap, capType, bearingOut,    degrees or null
 *       text, danger (0-3), speedLimit (km/h, 0 = end of limit, null),
 *       wpType,                      short badge text such as "WPM", or ''
 *       tulip: {kind:'vector', turn, roadIn, roadOut, junctions, symbols}
 *            | {kind:'image', src} | null,
 *       noteImages[], blocks[], lat, lon, trackIndex } ],
 *     track: [{lat, lon}] or missing }
 * ===================================================================== */

import { haversine, bearing } from './geo.js';

/* ---------- Field names accepted by the best-effort parser -----------
 * Names are compared in lower case with everything but letters and digits
 * removed, so "Total_KM", "totalKm" and "total-km" are all "totalkm".   */
export const ALIASES = {
  total:   ['totalkm', 'kmtotal', 'totaldistance', 'distancetotal', 'totalm', 'totaldist', 'disttotal',
            'cumulative', 'cumulativedistance', 'odo', 'odometer', 'total', 'distancekm', 'distancem', 'distance', 'dist', 'km', 'tot'],
  partial: ['partialkm', 'kmpartial', 'partialdistance', 'distancepartial', 'partialm', 'partialdist', 'interkm',
            'intermediate', 'interval', 'partial', 'part', 'inter', 'leg'],
  cap:     ['cap', 'capheading', 'capout', 'heading', 'bearing', 'bearingout', 'course', 'azimuth'],
  text:    ['text', 'note', 'notes', 'instruction', 'instructions', 'description', 'desc', 'comment', 'info', 'label', 'name'],
  danger:  ['danger', 'dangerlevel', 'dangers', 'warning', 'caution'],
  speed:   ['speedlimitkmh', 'speedlimit', 'maxspeed', 'speed'],
  type:    ['waypointtype', 'wptype', 'type'],
  image:   ['tulip', 'tulipimage', 'tulipsvg', 'tulippng', 'image', 'img', 'svg', 'picture', 'diagram', 'icon'],
  lat:     ['lat', 'latitude'],
  lon:     ['lon', 'lng', 'long', 'longitude'],
  index:   ['trackindex', 'trackidx', 'pointindex'],
};

/* Badge shown for each .rdbk waypoint type. */
const WP_TYPES = {
  masked: 'WPM', control: 'WPC', security: 'WPS', navigation: 'WPN', precise: 'WPP', visible: 'WPV', eclipse: 'WPE',
  start: 'START', finish: 'FINISH', ss_start: 'DSS', ss_end: 'ASS',
};
/* OpenRally marker elements that become a badge. */
const OPENRALLY_BADGES = ['dss', 'ass', 'dz', 'fz', 'wpm', 'wpe', 'wps', 'wpc', 'wpv', 'wpp', 'wpn', 'checkpoint',
  'timecontrol', 'stop', 'neutralization', 'fn', 'dt', 'ft', 'fuel', 'medical', 'passagecontrol'];

/* ===================================================================== */

export function sniff(buffer) {
  const b = new Uint8Array(buffer, 0, Math.min(1024, buffer.byteLength));
  const s = String.fromCharCode(...b);
  if (s.includes('%PDF-')) return 'pdf';
  if (s.startsWith('PK\x03\x04') || s.startsWith('PK\x05\x06')) return 'zip';
  const t = decode(buffer.slice(0, 1024)).trimStart();
  if (t[0] === '{' || t[0] === '[') return 'json';
  if (t[0] === '<') return 'xml';
  return 'unknown';
}

function decode(buffer) {
  const b = new Uint8Array(buffer);
  const enc = b[0] === 0xff && b[1] === 0xfe ? 'utf-16le' : b[0] === 0xfe && b[1] === 0xff ? 'utf-16be' : 'utf-8';
  return new TextDecoder(enc).decode(b);
}

/**
 * Parse anything that is not a PDF.
 * Never throws: returns { model | null, report }. `report` feeds the inspector.
 * @param getJSZip async () => JSZip   (the CDN library is loaded only if needed)
 * @param opts.force  try the best-effort parser on an unknown .rdbk version
 */
export async function parseRoadbook(name, buffer, getJSZip, opts = {}) {
  const report = { name, size: buffer.byteLength, container: sniff(buffer), entries: [], chosen: null,
                   format: null, detected: null, outline: '', error: null, canForce: false };
  let model = null;
  try {
    const docs = [];                       // candidate documents: {name, text}
    let images = {};                       // zip images: lower-case path and base name -> data URI
    if (report.container === 'zip') {
      const JSZip = await getJSZip();
      const zip = await JSZip.loadAsync(buffer);
      const files = Object.values(zip.files).filter(f => !f.dir && !/(^|\/)(__MACOSX|\.DS_Store)/.test(f.name));
      for (const f of files) {
        const text = /\.(json|xml|gpx|txt|rdbk|kml|svg)$/i.test(f.name) || !/\.\w+$/.test(f.name);
        const entry = { name: f.name, preview: null };
        report.entries.push(entry);
        if (text) {
          const buf = await f.async('arraybuffer');
          const kind = sniff(buf), str = decode(buf);
          entry.size = buf.byteLength; entry.preview = shorten(str).slice(0, 3000);
          if ((kind === 'json' || kind === 'xml') && !/\.svg$/i.test(f.name)) docs.push({ name: f.name, text: str });
        }
      }
      // roadbook.json first, then the biggest document.
      const rank = d => /(^|\/)roadbook\.json$/i.test(d.name) ? Infinity : /(^|\/)(media|manifest|package)\.json$/i.test(d.name) ? 0 : d.text.length;
      docs.sort((a, b) => rank(b) - rank(a));
      if (!docs.length) throw new Error('The archive contains no JSON or XML document.');
      if (!/"rdbk_version"/.test(docs[0].text)) images = await zipImages(files);
    } else if (report.container === 'json' || report.container === 'xml') {
      docs.push({ name, text: decode(buffer) });
      report.entries.push({ name, size: buffer.byteLength, preview: shorten(docs[0].text).slice(0, 3000) });
    } else {
      report.entries.push({ name, size: buffer.byteLength, preview: hexDump(buffer) });
      throw new Error('This is not a ZIP, JSON, XML or PDF file.');
    }

    let firstError = null;
    for (const doc of docs) {
      try {
        report.chosen = doc.name;
        model = parseDocument(doc.text, images, report, opts);
        break;
      } catch (e) { firstError ??= { e, doc: doc.name, outline: report.outline }; if (report.canForce) break; }
    }
    if (!model) {
      report.chosen = firstError.doc; report.outline = firstError.outline;
      throw firstError.e;
    }
    if (!model.title) model.title = name.replace(/\.\w+$/, '');
    report.format = model.format;
  } catch (e) {
    model = null;
    report.error = e.message || String(e);
  }
  return { model, report };
}

/** Choose a parser for one JSON or XML document. Add your own variants here. */
function parseDocument(text, images, report, opts) {
  const t = text.replace(/^\uFEFF/, '').trimStart();
  if (t[0] === '<') {
    const xml = new DOMParser().parseFromString(t, 'application/xml');
    if (xml.querySelector('parsererror')) throw new Error('The XML document is not well formed.');
    const obj = xmlToObject(xml.documentElement);
    report.outline = outline(obj, xml.documentElement.localName);
    if (hasOpenRally(xml)) return parseOpenRally(xml);
    return parseGeneric(obj, images, report);
  }
  let json;
  try { json = JSON.parse(t); } catch (e) { throw new Error('The JSON document is damaged: ' + e.message); }
  report.outline = outline(json, 'root');
  if (json && json.rdbk_version !== undefined && !opts.force) {
    // The standard says a reader MUST refuse versions it does not know.
    if (json.rdbk_version !== 1) {
      report.canForce = true;
      throw new Error(`This file follows version ${json.rdbk_version} of the .rdbk standard; this app knows version 1.`);
    }
    return parseRdbkV1(json);
  }
  // Same shape without a (known) version number: worth a try as version 1.
  if (json && Array.isArray(json.track) && Array.isArray(json.notes)) {
    try {
      const model = parseRdbkV1(json);
      model.format = '.rdbk, unknown version read as v1';
      model.warnings.push('This .rdbk version is not known to the app. Check the notes before you ride.');
      return model;
    } catch { /* fall through to the best-effort parser */ }
  }
  return parseGeneric(json, images, report);
}

/* ================= 1. The .rdbk standard, version 1 ================== */

export function parseRdbkV1(doc) {
  const track = doc.track, notes = doc.notes, warnings = [];
  if (!Array.isArray(track) || track.length < 2) throw new Error('"track" must list at least two points.');
  if (!Array.isArray(notes) || !notes.length) throw new Error('"notes" is missing or empty.');

  // The file stores no distances: they are always computed from the track.
  const cum = cumulative(track);
  const library = doc.symbols || {};
  const missing = new Set();
  let road = 2, prevM = null;                        // default road type: track

  const waypoints = notes.map((n, i) => {
    const at = n.track_index;
    if (!Number.isInteger(at) || at < 0 || at >= track.length) throw new Error(`Note ${i + 1}: track_index ${at} is not a point of the track.`);
    const roadOut = n.road_type ?? road;             // stays in force until changed
    const roadIn = i === 0 ? roadOut : road;
    road = roadOut;
    const inB = trackBearing(track, at, -1), outB = trackBearing(track, at, +1);
    const m = Math.round(cum[at]);
    const partialM = prevM === null ? 0 : m - prevM;
    prevM = m;

    const symbols = (n.symbols || []).flatMap(s => {
      const src = safeImage(library[s.name]);
      if (!src) { missing.add(s.name); return []; }
      return [{ src, x: s.position?.[0] || 0, y: s.position?.[1] || 0, size: s.size || 40, angle: s.angle || 0, mirrored: !!s.mirrored }];
    });
    const imported = n.imported_tulip && n.imported_tulip.shown !== false ? safeImage(n.imported_tulip.image) : null;
    const type = n.waypoint_type || '';

    return {
      num: i + 1, m, partialM,
      cap: numberOrNull(n.cap), capType: n.cap_type || '',
      bearingOut: outB ?? inB,
      text: n.text || '',
      danger: clampDanger(n.danger),
      speedLimit: numberOrNull(n.speed_limit_kmh),
      wpType: WP_TYPES[type] || type.toUpperCase(),
      tulip: imported ? { kind: 'image', src: imported } : {
        kind: 'vector', roadIn, roadOut,
        turn: outB === null ? null : inB === null ? 0 : ((outB - inB + 540) % 360) - 180,
        junctions: (n.junctions || []).filter(j => j.from && j.to).map(j => ({ from: j.from, to: j.to, road: j.road_type ?? 2 })),
        symbols,
      },
      noteImages: [],
      blocks: (n.blocks || []).map(b => ({ type: b.type, placement: b.placement || 'after', text: b.text || '',
                                           image: safeImage(b.image), audio: /^data:audio\//.test(b.audio || '') ? b.audio : null })),
      lat: track[at].lat, lon: track[at].lon, trackIndex: at,
    };
  });
  if (missing.size) warnings.push('Symbols missing from the file: ' + [...missing].join(', '));
  return { title: doc.meta?.title || '', author: doc.meta?.author || doc.meta?.organization || '',
           format: '.rdbk standard v1', warnings, waypoints, track };
}

function cumulative(track) {
  const out = [0];
  for (let i = 1; i < track.length; i++) out.push(out[i - 1] + haversine(track[i - 1], track[i]));
  return out;
}

/** Heading arriving at (dir -1) / leaving (dir +1) a track point, measured to
 *  the nearest point at least 1 m away, as the standard defines it. */
function trackBearing(track, i, dir) {
  for (let k = i + dir; k >= 0 && k < track.length; k += dir) {
    if (haversine(track[i], track[k]) >= 1) return dir > 0 ? bearing(track[i], track[k]) : bearing(track[k], track[i]);
  }
  return null;
}

/* ======================== 2. OpenRally GPX =========================== */

const isOpenRally = el => /openrally/i.test(el.namespaceURI || '') || el.prefix === 'openrally';
const hasOpenRally = xml => [...xml.getElementsByTagName('*')].some(isOpenRally);

function parseOpenRally(xml) {
  const warnings = [];
  const all = [...xml.getElementsByTagName('*')];
  const units = all.find(e => isOpenRally(e) && e.localName === 'units')?.textContent.trim().toLowerCase() || 'metric';
  const toM = units.startsWith('stat') || units.startsWith('imp') ? 1609.344 : 1000;   // the schema really spells it "statue"
  let prev = 0;
  const waypoints = [];
  for (const wpt of all.filter(e => e.localName === 'wpt' || e.localName === 'rtept')) {
    const ext = {};                                  // openrally tags of this waypoint
    for (const e of wpt.getElementsByTagName('*')) if (isOpenRally(e)) ext[e.localName] ??= e;
    const val = k => ext[k]?.textContent.trim() || '';
    const km = parseNumber(val('distance'));
    if (km === null) continue;                       // a plain GPX waypoint, not a note
    if (ext.reset || ext.resettozero) warnings.push(`Note ${waypoints.length + 1} resets the trip; total distances were kept as written.`);
    const child = tag => [...wpt.children].find(c => c.localName === tag)?.textContent.trim() || '';
    const m = Math.round(km * toM);
    const badges = OPENRALLY_BADGES.filter(b => ext[b]).map(b => b.toUpperCase());
    const dz = ext.dz ? parseNumber(val('speed')) ?? parseNumber(val('dz')) : parseNumber(val('speed'));
    const tulip = resolveImage(val('tulip'), {}), notes = resolveImage(val('notes'), {});
    waypoints.push({
      num: waypoints.length + 1, m, partialM: waypoints.length ? m - prev : 0,
      cap: parseNumber(val('cap') || val('capheading')), capType: '', bearingOut: null,
      // Files with drawn notes usually carry a useless auto-generated <name>.
      text: child('desc') || child('cmt') || (notes ? '' : child('name')),
      danger: clampDanger(parseNumber(val('danger')) ?? (ext.threedanger ? 3 : ext.twodanger ? 2 : ext.onedanger ? 1 : 0)),
      speedLimit: ext.fz ? 0 : dz,
      wpType: badges.join(' '),
      tulip: tulip ? { kind: 'image', src: tulip } : null,
      noteImages: notes ? [notes] : [], blocks: [],
      lat: parseNumber(wpt.getAttribute('lat')), lon: parseNumber(wpt.getAttribute('lon')),
    });
    prev = m;
  }
  if (!waypoints.length) throw new Error('OpenRally GPX without any <openrally:distance> waypoint.');
  const title = all.find(e => e.localName === 'name' && ['metadata', 'rte', 'trk'].includes(e.parentElement?.localName))?.textContent.trim();
  return { title: title || '', author: '', format: 'OpenRally GPX', warnings, waypoints,
           track: matchTrack(all.filter(e => e.localName === 'trkpt').map(e => ({ lat: +e.getAttribute('lat'), lon: +e.getAttribute('lon') })), waypoints) };
}

/** Find each waypoint on the track, in order. Returns null if they do not fit. */
function matchTrack(track, waypoints) {
  if (track.length < 2 || !track.every(p => Number.isFinite(p.lat) && Number.isFinite(p.lon))) return null;
  const cum = cumulative(track), scale = cum[cum.length - 1] / (waypoints[waypoints.length - 1].m || 1);
  let from = 0;
  const found = waypoints.map(w => {
    // Look only near the expected distance: the route may cross itself.
    const m = w.m * scale, slack = 200 + m * 0.05;
    let best = -1, d = 100;
    for (let i = from; i < track.length && cum[i] <= m + slack; i++) {
      if (cum[i] < m - slack || w.lat === null || w.lon === null) continue;
      const x = haversine(track[i], w);
      if (x < d) { d = x; best = i; }
    }
    if (best >= 0) from = best;
    return best;
  });
  if (found.includes(-1)) return null;
  waypoints.forEach((w, i) => { w.trackIndex = found[i]; });
  return track;
}

/* ================== 3. Best effort for other files =================== */

function parseGeneric(root, images, report) {
  const best = findWaypointList(root);
  if (!best) throw new Error('No list of waypoints with distances was found. Check the structure below and extend ALIASES in js/parser.js.');
  const warnings = ['Unknown roadbook variant: read with best-effort field matching. Check the distances before you ride.'];
  const rows = best.rows.map(flatten);
  const used = {};
  const pick = (row, field) => {
    for (const k of ALIASES[field]) if (row[k] !== undefined && row[k] !== null && row[k] !== '') { used[field] ??= k; return row[k]; }
    return null;
  };
  const totals = rows.map(r => parseNumber(pick(r, 'total')));
  const partials = rows.map(r => parseNumber(pick(r, 'partial')));

  let metres;
  if (totals.every(v => v !== null)) {
    metres = totals.map(v => v * unitFactor(used.total, totals, rows, 'total'));
  } else if (partials.some(v => v !== null)) {
    let sum = 0; const f = unitFactor(used.partial, partials, rows, 'partial');
    metres = partials.map(v => sum += (v || 0) * f);
    warnings.push('No total distances in the file: they were summed from the partials.');
  } else {                                           // index into a track
    const track = findTrack(root), cum = track && cumulative(track);
    metres = cum && rows.map(r => cum[parseNumber(pick(r, 'index'))]);
    if (!metres || metres.some(v => v === undefined)) throw new Error('Waypoints were found, but no usable distances.');
  }
  if (metres.some((v, i) => i && v < metres[i - 1] - 1)) warnings.push('The distances are not always increasing.');

  const waypoints = rows.map((r, i) => {
    const m = Math.round(metres[i]), img = resolveImage(pick(r, 'image'), images);
    const type = pick(r, 'type'), text = pick(r, 'text');
    return {
      num: i + 1, m, partialM: i ? m - Math.round(metres[i - 1]) : 0,
      cap: parseNumber(pick(r, 'cap')), capType: '', bearingOut: null,
      text: typeof text === 'string' || typeof text === 'number' ? String(text) : '',
      danger: clampDanger(pick(r, 'danger')), speedLimit: parseNumber(pick(r, 'speed')),
      wpType: typeof type === 'string' && type.length <= 12 ? type.toUpperCase() : '',
      tulip: img ? { kind: 'image', src: img } : null,
      noteImages: [], blocks: [], lat: parseNumber(pick(r, 'lat')), lon: parseNumber(pick(r, 'lon')),
    };
  });
  report.detected = { list: best.path, rows: rows.length, fields: used };
  const meta = flatten(root.meta || root.metadata || root.info || root);
  const title = meta.title ?? meta.name;
  return { title: typeof title === 'string' ? title : '', author: typeof meta.author === 'string' ? meta.author : '',
           format: 'Best-effort match', warnings, waypoints };
}

/** The array of objects that looks most like waypoints, or null. */
function findWaypointList(root) {
  let best = null;
  const has = (row, field) => ALIASES[field].some(k => row[k] !== undefined);
  (function walk(v, path, depth) {
    if (!v || typeof v !== 'object' || depth > 8) return;
    if (Array.isArray(v)) {
      const rows = v.filter(o => o && typeof o === 'object' && !Array.isArray(o));
      if (rows.length >= 2 && rows.length === v.length) {
        const row = flatten(rows[1]);
        if (has(row, 'total') || has(row, 'partial') || has(row, 'index')) {
          const score = Object.keys(ALIASES).filter(f => has(row, f)).length;
          if (!best || score > best.score) best = { rows, path, score };
        }
      }
      v.slice(0, 3).forEach((x, i) => walk(x, `${path}[${i}]`, depth + 1));
    } else for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`, depth + 1);
  })(root, 'root', 0);
  return best;
}

function findTrack(root) {
  let found = null;
  (function walk(v, depth) {
    if (found || !v || typeof v !== 'object' || depth > 5) return;
    if (Array.isArray(v) && v.length > 1) {
      const pts = v.map(p => { const f = p && typeof p === 'object' ? flatten(p) : {};
        return { lat: parseNumber(f.lat ?? f.latitude ?? f['0']), lon: parseNumber(f.lon ?? f.lng ?? f.longitude ?? f['1']) }; });
      if (pts.every(p => p.lat !== null && p.lon !== null)) found = pts;
    } else if (!Array.isArray(v)) Object.values(v).forEach(x => walk(x, depth + 1));
  })(root, 0);
  return found;
}

/** {Distance: {total_km: 3}} -> {distancetotalkm: 3, totalkm: 3} */
function flatten(obj) {
  const out = {}, norm = k => k.toLowerCase().replace(/[^a-z0-9]/g, '');
  (function walk(o, prefix, depth) {
    for (const [k, v] of Object.entries(o)) {
      const key = norm(k), isObj = v && typeof v === 'object' && !Array.isArray(v);
      if (isObj && depth < 2) walk(v, prefix + key, depth + 1);
      else { out[key] ??= v; if (prefix) out[prefix + key] ??= v; }
    }
  })(obj, '', 0);
  return out;
}

/** Metres per unit: from the field name, a "km" suffix, or the numbers. */
function unitFactor(key, values, rows, field) {
  if (/km/.test(key)) return 1000;
  if (/(^|[a-z])m$|met(er|re)s?$/.test(key) && !/cum$/.test(key)) return 1;
  const raw = rows.map(r => r[key]).find(v => typeof v === 'string');
  if (raw && /km/i.test(raw)) return 1000;
  if (raw && /\d\s*m\b/i.test(raw)) return 1;
  const nums = values.filter(v => v !== null);
  // Whole numbers in the hundreds or more can only be metres.
  return nums.every(Number.isInteger) && Math.max(...nums) >= (field === 'total' ? 1000 : 100) ? 1 : 1000;
}

/* ============================= Helpers =============================== */

function numberOrNull(v) { return Number.isFinite(v) ? v : null; }

/** "12,34 km" -> 12.34, anything without a number -> null */
function parseNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const m = v.replace(',', '.').match(/-?\d+(\.\d+)?/);
  return m ? parseFloat(m[0]) : null;
}

function clampDanger(v) {
  if (v === true) return 1;
  if (typeof v === 'string' && /!/.test(v)) return Math.min(3, v.match(/!/g).length);
  return Math.max(0, Math.min(3, Math.round(parseNumber(v) || 0)));
}

/** Only embedded images are used: no request ever leaves the phone. */
function safeImage(v) { return typeof v === 'string' && /^data:image\//i.test(v) ? v : null; }

function resolveImage(v, images) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (safeImage(s)) return s;
  if (/^(<\?xml[^>]*>\s*)?<svg/i.test(s)) return svgUri(s);
  const compact = s.replace(/\s+/g, '');
  if (/^iVBOR/.test(compact)) return 'data:image/png;base64,' + compact;
  if (/^\/9j\//.test(compact)) return 'data:image/jpeg;base64,' + compact;
  if (/^(PHN2Z|PD94b)/.test(compact)) return 'data:image/svg+xml;base64,' + compact;
  const path = s.toLowerCase();
  return images[path] || images[path.split('/').pop()] || null;
}

function svgUri(s) {
  if (!/xmlns=/.test(s)) s = s.replace(/<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(s);
}

async function zipImages(files) {
  const mime = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' };
  const out = {};
  for (const f of files) {
    const ext = f.name.split('.').pop().toLowerCase();
    if (!mime[ext]) continue;
    const uri = `data:${mime[ext]};base64,` + await f.async('base64');
    out[f.name.toLowerCase()] = uri;
    out[f.name.toLowerCase().split('/').pop()] ??= uri;
  }
  return out;
}

/** XML element -> plain object, so that XML and JSON share one parser. */
function xmlToObject(el) {
  if (el.localName === 'svg') return new XMLSerializer().serializeToString(el);
  const kids = [...el.children], out = {};
  for (const a of el.attributes) if (!a.name.startsWith('xmlns')) out[a.localName] = a.value;
  if (!kids.length) {
    const text = el.textContent.trim();
    if (!Object.keys(out).length) return text;
    if (text) out.text = text;
    return out;
  }
  for (const k of kids) {
    const v = xmlToObject(k), name = k.localName;
    if (out[name] === undefined) out[name] = v;
    else if (Array.isArray(out[name])) out[name].push(v);
    else out[name] = [out[name], v];
  }
  return out;
}

/* ---------------- Text used by the inspector screen ------------------ */

function shorten(s) { return s.replace(/[A-Za-z0-9+/=]{120,}/g, m => m.slice(0, 24) + `...(${m.length} chars)`); }

/** A compact description of keys, types and first values. */
export function outline(value, name) {
  const lines = [];
  (function walk(v, label, depth) {
    if (lines.length > 220) return;
    const pad = '  '.repeat(depth);
    if (Array.isArray(v)) {
      lines.push(`${pad}${label}: list of ${v.length}`);
      if (v.length && depth < 7) walk(v[Math.min(1, v.length - 1)], `[${Math.min(1, v.length - 1)}]`, depth + 1);
    } else if (v && typeof v === 'object') {
      const keys = Object.keys(v);
      lines.push(`${pad}${label}: object (${keys.length} keys)`);
      if (depth < 7) keys.slice(0, 40).forEach(k => walk(v[k], k, depth + 1));
      if (keys.length > 40) lines.push(`${pad}  ... ${keys.length - 40} more keys`);
    } else lines.push(`${pad}${label}: ${typeof v} = ${shorten(JSON.stringify(v) ?? '').slice(0, 90)}`);
  })(value, name, 0);
  return lines.join('\n');
}

function hexDump(buffer) {
  const b = [...new Uint8Array(buffer.slice(0, 256))], out = [];
  for (let i = 0; i < b.length; i += 16) {
    const r = b.slice(i, i + 16);
    out.push(r.map(x => x.toString(16).padStart(2, '0')).join(' ').padEnd(48) + ' ' + r.map(x => x > 31 && x < 127 ? String.fromCharCode(x) : '.').join(''));
  }
  return out.join('\n');
}
