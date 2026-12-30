// Run with:  node --test tests/*.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { findEdges } from '../js/pdfview.js';

const W = 1000, H = 1414;
function page(paper = 255) {
  const d = new Uint8ClampedArray(W * H * 4).fill(paper);
  const box = (x0, y0, x1, y1, v) => { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) d.fill(v, (y * W + x) * 4, (y * W + x) * 4 + 3); };
  return { d, box, edges: (x0 = 0, x1 = W) => findEdges(d, W, H, x0, x1) };
}
test('edges: box lines count, short lines and text do not', () => {
  const p = page(); for (const y of [100, 300, 500]) p.box(50, y, 950, y + 2, 0);
  p.box(60, 250, 200, 252, 0);                                  // frame around the partial
  p.box(300, 150, 700, 200, 0);                                 // a dark picture, narrower than half
  assert.deepEqual(p.edges(), [100, 300, 500]);
});
test('edges: dashed and grey lines, dark pages, filled header', () => {
  const p = page(); for (let x = 50; x < 950; x += 12) p.box(x, 100, x + 9, 101, 150);
  p.box(50, 400, 950, 440, 60); assert.deepEqual(p.edges(), [100, 400, 440]);
  const n = page(10); n.box(50, 200, 950, 203, 230); assert.deepEqual(n.edges(), [200]);
});
test('edges: two columns are independent', () => {
  const p = page(); p.box(20, 100, 480, 102, 0); p.box(520, 250, 980, 252, 0);
  assert.deepEqual([p.edges(0, 500), p.edges(500, 1000)], [[100], [250]]);
});
