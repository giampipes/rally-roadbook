/* =====================================================================
 * pdfview.js - shows a PDF as one continuous strip.
 *
 * Each page gives one or two "slices" (its roadbook columns), cropped and
 * stacked without gaps. Only the slices near the screen are rendered, so a
 * 200-page roadbook does not exhaust the phone's memory.
 *
 * Positions are stored as {page, col, fy}: fy is the height on the page as
 * a fraction, so calibration survives cropping, rotation and resizing.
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
          fy: Math.min(1, fy + t.size * 0.75 / h) };        // just under the digits, so the line does not hide them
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
    return best.length >= 3 ? best : [];
  }

  destroy() {
    this.alive = false;
    this.slices.forEach(s => this.release(s));
    this.slices = [];
    this.doc?.destroy();
  }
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
