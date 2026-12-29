/* =====================================================================
 * tulip.js - draws one tulip diagram as SVG.
 * Geometry of the .rdbk standard: a 230 x 162 box, origin in the centre,
 * y pointing up. You arrive from the bottom edge and leave by the arrow.
 * ===================================================================== */

const NS = 'http://www.w3.org/2000/svg';
const el = (tag, attrs) => {
  const e = document.createElementNS(NS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  return e;
};

/* Road strokes: 1 tarmac (double line), 2 track, 3 low-visible track,
 * 4 off track, 5 bike lane. Every road is 8 units wide. */
const DASH = { 3: '24 8 8 8', 4: '8 8' };

export function drawTulip(tulip, danger = 0) {
  const svg = el('svg', { viewBox: '-115 -81 230 162', class: 'tulip', role: 'img' });
  const roads = el('g', {}), centres = el('g', {}), top = el('g', {});
  svg.append(roads, centres, top);

  const line = (x1, y1, x2, y2, type, colour) => {
    const base = { x1, y1, x2, y2 };
    roads.append(el('line', { ...base, stroke: colour, 'stroke-width': 8, 'stroke-dasharray': DASH[type] || 'none' }));
    // Tarmac = the same line hollowed out. Drawn above all roads so junctions merge.
    if (type === 1) centres.append(el('line', { ...base, stroke: '#fff', 'stroke-width': 3 }));
  };

  if (tulip?.kind === 'image') {
    const img = el('image', { x: -115, y: -81, width: 230, height: 162, preserveAspectRatio: 'xMidYMid meet' });
    img.setAttribute('href', tulip.src);
    roads.append(img);
  } else if (tulip) {
    // Other roads of the junction: grey, so your own route stands out.
    for (const j of tulip.junctions) line(j.from[0], -j.from[1], j.to[0], -j.to[1], j.road, '#767676');
    // The road you arrive on, with the ball that marks where you come from.
    line(0, 70, 0, 0, tulip.roadIn, '#000');
    top.append(el('circle', { cx: 0, cy: 70, r: 8, fill: '#000' }));
    // The road you leave on (none at the last note).
    if (tulip.turn === null) {
      top.append(el('circle', { cx: 0, cy: 0, r: 8, fill: '#000' }));
    } else {
      // Keep U-turns from hiding the incoming road.
      const a = Math.max(-158, Math.min(158, tulip.turn)) * Math.PI / 180, L = 56;
      const dx = Math.sin(a), dy = -Math.cos(a);
      line(0, 0, dx * L, dy * L, tulip.roadOut, '#000');
      roads.append(el('circle', { cx: 0, cy: 0, r: 4, fill: '#000' }));     // round the elbow
      const p = (f, s) => `${dx * f - dy * s},${dy * f + dx * s}`;
      top.append(el('polygon', { points: `${p(L + 20, 0)} ${p(L - 4, 13)} ${p(L - 4, -13)}`, fill: '#000' }));
    }
    for (const s of tulip.symbols) {
      const g = el('g', { transform: `translate(${s.x} ${-s.y}) rotate(${s.angle}) scale(${s.mirrored ? -1 : 1} 1)` });
      const img = el('image', { x: -s.size / 2, y: -s.size / 2, width: s.size, height: s.size });
      img.setAttribute('href', s.src);
      g.append(img); top.append(g);
    }
  }

  if (danger) {
    const t = el('text', { x: -109, y: -42, fill: '#d00000', 'font-size': 46, 'font-weight': 900, 'font-family': 'system-ui, sans-serif' });
    t.textContent = '!'.repeat(danger);
    top.append(t);
  }
  return svg;
}
