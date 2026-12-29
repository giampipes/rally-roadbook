/* =====================================================================
 * demo.js - a 14-note training roadbook of about 5 km.
 * It is a real .rdbk v1 document, read by the same parser as your files,
 * so it doubles as an example of the format.
 * ===================================================================== */

const svg = body => 'data:image/svg+xml;base64,' +
  btoa(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${body}</svg>`);

const SYMBOLS = {
  'flag.svg':   svg('<path d="M20 95V8" stroke="#000" stroke-width="7"/><path d="M22 10h62v42H22z" fill="#fff" stroke="#000" stroke-width="4"/><path d="M22 10h21v14H22zM64 10h20v14H64zM43 24h21v14H43zM22 38h21v14H22zM64 38h20v14H64z"/>'),
  'tree.svg':   svg('<path d="M50 5 85 62H15zM50 30 92 80H8z" fill="#000"/><path d="M44 78h12v18H44z"/>'),
  'house.svg':  svg('<path d="M10 48 50 12l40 36v44H10z" fill="#fff" stroke="#000" stroke-width="8"/><path d="M42 62h18v30H42z"/>'),
  'water.svg':  svg('<g fill="none" stroke="#0057b8" stroke-width="10"><path d="M4 30q12-16 23 0t23 0 23 0 23 0"/><path d="M4 55q12-16 23 0t23 0 23 0 23 0"/><path d="M4 80q12-16 23 0t23 0 23 0 23 0"/></g>'),
  'bridge.svg': svg('<path d="M28 5 38 25v50L28 95M72 5 62 25v50l10 20" fill="none" stroke="#000" stroke-width="8"/>'),
  'stop.svg':   svg('<path d="M32 5h36l27 27v36L68 95H32L5 68V32z" fill="#d00000"/><text x="50" y="62" font-family="sans-serif" font-weight="900" font-size="32" text-anchor="middle" fill="#fff">STOP</text>'),
  'gate.svg':   svg('<path d="M8 20v65M92 20v65M8 32h84M8 52h84M8 72h84" stroke="#000" stroke-width="8"/>'),
};

/* Legs: heading out of the note, metres to the next note, the note itself. */
const LEGS = [
  [ 40,  310, { text: 'START. Reset trip. Leave the car park', waypoint_type: 'start', road_type: 1, symbols: [['flag.svg', -70, 0, 44]] }],
  [125,  270, { text: 'Right, leave tarmac onto gravel', road_type: 2, junctions: [[0, 62, 1]] }],
  [ 95,  430, { text: 'Keep left at the farm', junctions: [[62, -35, 2]], symbols: [['house.svg', -75, 0, 38]] }],
  [ 98,  180, { text: 'Dip', danger: 1 }],
  [ 15,  360, { text: 'Left at the lone tree', cap: 15, junctions: [[0, 60, 2], [72, 0, 3]], symbols: [['tree.svg', 72, 40, 42]] }],
  [340,  520, { text: 'Speed zone, village', waypoint_type: 'dz', speed_limit_kmh: 30, symbols: [['house.svg', 70, 20, 40]] }],
  [335,  240, { text: 'End of speed zone', waypoint_type: 'fz', speed_limit_kmh: 0 }],
  [ 60,  490, { text: 'Right after the bridge. Follow the river', junctions: [[0, 62, 2]], symbols: [['bridge.svg', 0, -40, 40]] }],
  [ 75,   90, { text: 'FORD. Deep on the left, stay right', danger: 3, symbols: [['water.svg', 45, 45, 44]] }],
  [172,  610, { text: 'Off track, follow the CAP to the fence', waypoint_type: 'masked', road_type: 4, cap: 172, cap_type: 'average' }],
  [255,  380, { text: 'Fence. Right, along it', road_type: 3, danger: 2, junctions: [[-70, 0, 3]], symbols: [['gate.svg', 0, 58, 36]] }],
  [225,  450, { text: 'Keep left, sandy', road_type: 2, junctions: [[45, 45, 2]] }],
  [305,  330, { text: 'STOP, cross the main road, then tarmac', waypoint_type: 'stop', danger: 2, road_type: 1, junctions: [[-75, 0, 1], [0, 62, 1]], symbols: [['stop.svg', 78, -40, 38]] }],
  [305,    0, { text: 'FINISH. Well done!', waypoint_type: 'finish', symbols: [['flag.svg', -60, 20, 48]] }],
];

export function demoRoadbook() {
  const track = [{ lat: 45.8271, lon: 9.4116 }], notes = [];
  for (const [heading, metres, { symbols, junctions, ...note }] of LEGS) {
    notes.push({
      track_index: track.length - 1, ...note,
      ...(junctions && { junctions: junctions.map(([x, y, road_type]) => ({ from: [0, 0], to: [x, y], road_type })) }),
      ...(symbols && { symbols: symbols.map(([name, x, y, size]) => ({ name, position: [x, y], size })) }),
    });
    // One track point roughly every 30 m.
    const steps = Math.ceil(metres / 30), a = heading * Math.PI / 180;
    for (let i = 0; i < steps; i++) {
      const p = track[track.length - 1], d = metres / steps;
      track.push({
        lat: +(p.lat + d * Math.cos(a) / 111195).toFixed(6),
        lon: +(p.lon + d * Math.sin(a) / (111195 * Math.cos(p.lat * Math.PI / 180))).toFixed(6),
      });
    }
  }
  return {
    rdbk_version: 1,
    meta: { title: 'Demo training loop', author: 'Rally Roadbook Trainer' },
    track, notes, symbols: SYMBOLS,
  };
}
