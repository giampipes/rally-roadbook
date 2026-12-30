/* =====================================================================
 * pdfview.js - shows a PDF as one continuous strip.
 *
 * Each page gives one or two "slices" (its roadbook columns), cropped and
 * stacked without gaps. Only the slices near the screen are rendered, so a
 * 200-page roadbook does not exhaust the phone's memory.
 *
 * Positions are stored as {page, col, fy}: fy is the height on the page as
 * a fraction, so calibration survives cropping, rotation and resizing.
 *
 * A marker belongs on the top edge of its note's box. boxTop() finds that
 * edge by looking for long horizontal lines in the page, so it also works
 * for scans without text.
 * ===================================================================== */

export class PdfView {
  constructor(strip) { this.strip = strip; this.slices = []; this.height = 0; this.busy = false; this.alive = true; }

  /** @param lib pdfjsLib  @param buffer ArrayBuffer (it is copied) */
  async load(lib, buffer, cMapUrl, onProgress) {
    this.doc = await lib.getDocument({
      data: new Uint8Array(buffer.slice(0)),
      cMapUrl, cMapPacked: true,
      isEvalSupported: false,          // never run code contained in a PDF (CVE-2024-4367)
    }).promise;
    this.pages = [];
    for (let i = 1; i <= this.doc.numPages; i++) {
      const page = await this.doc.getPage(i);
      const v = page.getViewport({ scale: 1 });
      this.pages.push({ page, w: v.width, h: v.height });
      onProgress?.(i, this.doc.numPages);
    }
  }

  /** (Re)build the strip. crop = {top, bottom, left, right} in % of the page. */
  layout({ width, cols, crop }) {
    this.cols = cols;
    const c = { t: crop.top / 100, b: crop.bottom / 100, l: crop.left / 100, r: crop.right / 100 };
    this.slices.forEach(s => this.release(s));
    this.strip.querySelectorAll('.slice').forEach(e => e.remove());
    this.slices = [];
    let top = 0;
    this.pages.forEach((p, page) => {
      const span = (1 - c.l - c.r) / cols;
      for (let col = 0; col < cols; col++) {
        const s = { page, col, x0: c.l + span * col, xw: span, y0: c.t, yh: 1 - c.t - c.b, top, canvas: null };
        s.scale = width / (span * p.w);
        s.width = width;
        s.height = s.yh * p.h * s.scale;
        s.div = document.createElement('div');
        s.div.className = 'slice';
        s.div.style.cssText = `top:${top}px;height:${s.height}px`;
        this.strip.append(s.div);
        top += s.height;
        this.slices.push(s);
      }
    });
    this.height = top;
    this.strip.style.height = top + 'px';
  }

  /** Render what is near the visible window and free the rest. */
  update(y, viewH) {
    this.window = [y - viewH * 1.2, y + viewH * 2.2, y + viewH / 2];
    for (const s of this.slices) if (s.canvas && !this.near(s, viewH)) this.release(s);
    this.pump();
  }
  near(s, extra = 0) { return s.top + s.height > this.window[0] - extra && s.top < this.window[1] + extra; }

  release(s) {
    s.stale = true; s.task?.cancel();
    if (s.canvas) { s.canvas.width = s.canvas.height = 0; s.canvas.remove(); s.canvas = null; }   // iOS frees memory only this way
  }

  async pump() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.alive) {
        const mid = this.window[2];
        const next = this.slices.filter(s => !s.canvas && !s.failed && this.near(s))
          .sort((a, b) => Math.abs(a.top + a.height / 2 - mid) - Math.abs(b.top + b.height / 2 - mid))[0];
        if (!next) break;
        await this.render(next);
      }
    } finally { this.busy = false; }
  }

  async render(s) {
    const { page, w, h } = this.pages[s.page];
    // Sharp text, but at most ~8 megapixels per slice.
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5, Math.sqrt(8e6 / (s.width * s.height)));
    const k = s.scale * dpr;
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(s.width * dpr); canvas.height = Math.ceil(s.height * dpr);
    s.stale = false;
    try {
      s.task = page.render({ canvasContext: canvas.getContext('2d', { alpha: false }),
        viewport: page.getViewport({ scale: k, offsetX: -s.x0 * w * k, offsetY: -s.y0 * h * k }) });
      await s.task.promise;
      if (s.stale) { canvas.width = 0; return; }
      s.canvas = canvas; s.div.append(canvas);
    } catch (e) {
      if (e?.name !== 'RenderingCancelledException') { s.failed = true; s.div.textContent = `Page ${s.page + 1} could not be drawn.`; console.error(e); }
    } finally { s.task = null; }
  }

  /** Strip pixel -> page position, and back. */
  yToPos(y) {
    const s = this.slices.find(s => y < s.top + s.height) || this.slices[this.slices.length - 1];
    return { page: s.page, col: s.col, fy: s.y0 + Math.max(0, Math.min(1, (y - s.top) / s.height)) * s.yh };
  }
  posToY(pos) {
    const s = this.slices[pos.page * this.cols + pos.col];
    return s ? s.top + Math.max(0, Math.min(1, (pos.fy - s.y0) / s.yh)) * s.height : null;
  }

  /**
   * Look for the column of total distances in the PDF's text layer.
   * A roadbook has one column of numbers that only ever increases: the
   * totals. Partials go up and down, so the longest increasing run wins.
   * Returns [{km, page, col, fy}], empty for scanned PDFs (no text).
   */
  async detectDistances(onProgress) {
    const groups = [];                       // numbers sharing x position and text height
    for (const s of this.slices) {
      const { page, w, h } = this.pages[s.page];
      if (s.col === 0) { s.words = joinText(await page.getTextContent(), page.getViewport({ scale: 1 })); onProgress?.(s.page + 1, this.pages.length); }
      const words = s.col === 0 ? s.words : this.slices[s.page * this.cols].words;
      for (const t of words) {
        const m = t.str.match(/^(\d{1,4}[.,]\d{1,3})\s*(km)?$/i);
        const fx = (t.x / w - s.x0) / s.xw, fy = t.y / h;
        if (!m || fx < 0 || fx > 1 || fy < s.y0 || fy > s.y0 + s.yh) continue;
        const item = { km: parseFloat(m[1].replace(',', '.')), page: s.page, col: s.col,
          fy, up: t.size * 1.2 / h };                       // up: a little above the digits
        const g = groups.find(g => Math.abs(g.fx - fx) < 0.05 && Math.abs(g.size - t.size) < g.size * 0.12);
        if (g) g.items.push(item); else groups.push({ fx, size: t.size, items: [item] });
      }
    }
    let best = [];
    for (const g of groups) {
      g.items.sort((a, b) => a.page - b.page || a.col - b.col || a.fy - b.fy);
      const run = longestIncreasing(g.items);
      if (run.length > best.length) best = run;
    }
    if (best.length < 3) return [];
    const found = await this.toBoxTops(best, onProgress);
    // No line above a number (an open first box, for example): use the usual gap.
    const gaps = found.map((f, i) => f.edge ? best[i].fy - f.fy : null).filter(g => g !== null).sort((a, b) => a - b);
    const gap = gaps[gaps.length >> 1];
    return found.map((f, i) => ({ km: f.km, page: f.page, col: f.col, fy: f.edge ? f.fy : Math.max(0, best[i].fy - (gap ?? best[i].up)), top: 1 }));
  }

  /**
   * Move positions (in riding order) to the top edge of the box they are in.
   * Returns copies; edge = false means nothing was found and fy is unchanged.
   */
  async toBoxTops(list, onProgress) {
    const out = [];
    for (const p of list) {
      const prev = out[out.length - 1], same = prev && prev.page === p.page && prev.col === p.col;
      const fy = await this.boxTop(p);
      const ok = fy !== null && !(same && fy <= prev.fy + 0.002);           // one box, one marker
      out.push({ ...p, fy: ok ? fy : p.fy, edge: ok });
      if (!same) onProgress?.(p.page + 1, this.pages.length);
    }
    return out;
  }

  /** Top edge of the box around {page, col, fy}, or null. */
  async boxTop({ page, col, fy }) {
    const near = 0.008, edges = (await this.edges(page))[col] || [];
    const touching = edges.filter(e => Math.abs(e - fy) <= near).sort((a, b) => Math.abs(a - fy) - Math.abs(b - fy))[0];
    const e = touching ?? edges.filter(e => e < fy).pop();
    return e !== undefined && fy - e < 0.45 ? e : null;
  }

  /** Horizontal lines of a page, one list per roadbook column (cached). */
  async edges(page) {
    this.found ??= new Map();
    const key = `${page}.${this.cols}.${this.slices[0]?.x0}.${this.slices[0]?.xw}`;
    if (!this.found.has(key)) {
      const p = this.pages[page], scale = 1000 / p.w, canvas = document.createElement('canvas');
      canvas.width = 1000; canvas.height = Math.round(p.h * scale);
      const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
      await p.page.render({ canvasContext: ctx, viewport: p.page.getViewport({ scale }) }).promise;
      const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      canvas.width = canvas.height = 0;
      this.found.set(key, this.slices.filter(s => s.page === page)
        .map(s => findEdges(data, width, height, Math.round(s.x0 * width), Math.round((s.x0 + s.xw) * width)).map(y => y / height)));
    }
    return this.found.get(key);
  }

  destroy() {
    this.alive = false;
    this.slices.forEach(s => this.release(s));
    this.slices = [];
    this.doc?.destroy();
  }
}

/**
 * Rows of an RGBA image that contain a horizontal line at least half as wide
 * as the column x0..x1. A thin line counts with its top; a filled bar (header,
 * coloured note) with its top and its bottom.
 */
export function findEdges(data, width, height, x0, x1) {
  const lum = i => (data[i] * 3 + data[i + 1] * 6 + data[i + 2]) / 10;
  // The paper is the most frequent brightness, so dark PDFs work as well.
  const seen = new Uint32Array(26);
  for (let i = 0; i < data.length; i += 4 * 37) seen[Math.floor(lum(i) / 10)]++;
  const paper = seen.indexOf(Math.max(...seen)) * 10 + 5;

  const edges = [], need = (x1 - x0) * 0.5;
  let start = -1;
  for (let y = 0; y <= height; y++) {
    let run = 0, gap = 0, line = false;
    for (let x = x0; y < height && x < x1 && !line; x++) {
      if (Math.abs(lum((y * width + x) * 4) - paper) > 60) { run += gap + 1; gap = 0; line = run >= need; }
      else if (run && ++gap > 3) run = gap = 0;                           // 3 px: dashed lines and scans
    }
    if (line && start < 0) start = y;
    if (!line && start >= 0) {
      edges.push(start);
      if (y - start > height * 0.012) edges.push(y);
      start = -1;
    }
  }
  return edges;
}

/** PDF text often comes in fragments ("12", ",", "34"): glue neighbours. */
function joinText(content, viewport) {
  const parts = content.items.filter(i => i.str?.trim()).map(i => {
    const [x, y] = viewport.convertToViewportPoint(i.transform[4], i.transform[5]);
    const size = Math.hypot(i.transform[2], i.transform[3]) || i.height || 1;
    return { str: i.str.trim(), x, y, w: i.width, size };
  }).sort((a, b) => Math.abs(a.y - b.y) > 1 ? a.y - b.y : a.x - b.x);
  const out = [];
  for (const p of parts) {
    const q = out[out.length - 1];
    if (q && Math.abs(q.y - p.y) < 1.5 && Math.abs(q.size - p.size) < q.size * 0.2 && p.x - (q.x + q.w) < q.size * 0.2 && p.x >= q.x) {
      q.str += p.str; q.w = p.x + p.w - q.x;
    } else out.push({ ...p });
  }
  // From baseline start to the centre of the number.
  return out.map(p => ({ str: p.str, size: p.size, x: p.x + p.w / 2, y: p.y - p.size * 0.35 }));
}

/** Longest strictly increasing run by km (items may be skipped). O(n log n) */
function longestIncreasing(items) {
  const tails = [], prev = new Array(items.length);
  items.forEach((it, i) => {
    let lo = 0, hi = tails.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (items[tails[mid]].km < it.km) lo = mid + 1; else hi = mid; }
    prev[i] = lo ? tails[lo - 1] : -1;
    tails[lo] = i;
  });
  const out = [];
  for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = prev[i]) out.unshift(items[i]);
  return out;
}
