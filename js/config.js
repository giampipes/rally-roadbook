/* =====================================================================
 * config.js - everything you are likely to want to tweak, in one place.
 * ===================================================================== */

export const VERSION = 7;     // shown at the end of the menu; the same number as in sw.js

/** CDN libraries. `integrity` makes the browser refuse a tampered file.
 *  If you change a version here, change it in sw.js too (offline cache). */
export const CDN = {
  pdf:       { url: 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',        integrity: 'sha384-/1qUCSGwTur9vjf/z9lmu/eCUYbpOTgSjmpbMQZ1/CtX2v/WcAIKqRv+U1DUCG6e' },
  pdfWorker: { url: 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js', integrity: 'sha384-SnzOobpRMLXZ52iJvZm/C0fYw0OQemTXzTjIsdsfMcrCtCEe9qgzxTd3RSklO5x2' },
  jszip:     { url: 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js',         integrity: 'sha384-+mbV2IY1Zk/X1p/nWllGySJSUN8uMs+gUAN10Or95UBH0fpj6GfKgPmgC5EXieXG' },
  cMaps: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/cmaps/',
};

/** User settings and their defaults (saved in localStorage once changed). */
export const DEFAULT_SETTINGS = {
  dark: false,
  wakeLock: true,
  glideSeconds: 1.6,    // time the strip takes for a correction or a button: higher = slower
  lineTopPct: 0,        // reading line position, % from the top of the strip (0 = nothing visible above it)
  trackingMode: 'auto', // 'auto', 'gpx', 'coord' (match coordinates) or 'trip' (tripmeter)
  vehicle: 'default',   // a name from TRACKING_PRESETS in trackingEngine.js, or 'custom'
  tracking: {},         // your changes to TRACKING_CONFIG in trackingEngine.js
  gpx: {},              // your changes to GPX_CONFIG in gpxEngine.js
  debug: false,         // debug overlay always on (it is always shown in sim mode)
  simSpeed: 50,         // km/h
  pdfCols: 1,           // 1 or 2 roadbook columns per PDF page
  cropOn: false,
  crop: { top: 6, bottom: 6, left: 0, right: 0 },   // % of the page
};

/** Keyboard / Bluetooth remote mapping: KeyboardEvent.key -> action name.
 *  Actions: plus, minus, plusBig, minusBig, next, prev, space, gps, snap
 *  To find out what your handlebar remote sends, open the menu > "Remote
 *  keys" and press its buttons: the key name is shown there. */
export const KEYMAP = {
  '+': 'plus', '=': 'plus', 'Add': 'plus',
  '-': 'minus', '_': 'minus', 'Subtract': 'minus',
  'ArrowDown': 'next',
  'ArrowUp': 'prev',
  'ArrowRight': 'plusBig',
  'ArrowLeft': 'minusBig',
  's': 'snap', 'S': 'snap',            // snap to the closest note
  ' ': 'space', 'Spacebar': 'space',   // sim mode: play/pause, otherwise: lock/follow
};
