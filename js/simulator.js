/* =====================================================================
 * simulator.js - rides the roadbook on your desk.
 * It only produces input: fake GPS fixes once a second (GPX track or
 * Mode A) or distance steps (Mode B). Everything else is the real tracking engine.
 * ===================================================================== */

import { haversine, bearing, interpolate } from './geo.js';

export class RouteSimulator {
  /** @param onEnd called when the end of the route is reached */
  constructor(engine, onEnd) {
    this.engine = engine; this.onEnd = onEnd;
    this.kmh = 50; this.playing = false; this.detour = false; this.side = 0;
    // The line to follow: the GPX, the roadbook's own track, or straight lines
    // between the waypoints. s = metres along it, m = roadbook distance.
    const src = engine.track || engine.points;
    let s = 0;
    this.line = engine.mode === 'gpx' ? engine.gpx.points.map(p => ({ ...p, s: p.m })) : src.map((p, i) => ({ lat: p.lat, lon: p.lon, m: p.m, s: i && engine.hasCoords ? s += haversine(src[i - 1], p) : 0 }));
    this.relocate();
  }

  /** Continue from the engine's place in the roadbook (after Prev/Next/Reset). */
  relocate() {
    this.s = this.engine.mode === 'gpx' ? this.engine.gpxPosition : this.engine.hasCoords ? interpolate(this.line.map(p => ({ m: p.m, y: p.s })), this.engine.position()) : 0;
    this.side = 0;
    this.engine.beginSession();               // Prev/Next moves the rider: that is no GPS glitch
    if (this.engine.mode !== 'trip') this.#sendFix(0);
  }

  play() {
    if (this.playing) return;
    this.playing = true;
    this.last = performance.now();
    this.timer = setInterval(() => this.#tick(), this.engine.mode !== 'trip' ? 1000 : 200);
  }
  pause() {
    this.playing = false;
    clearInterval(this.timer);
    if (this.engine.mode !== 'trip') this.#sendFix(0); else this.engine.ingestDistance(0, { speed: 0 });
  }

  #tick() {
    const now = performance.now(), dt = Math.min(2, (now - this.last) / 1000), v = this.kmh / 3.6;
    this.last = now;
    if (this.engine.mode !== 'trip') {
      const end = this.line[this.line.length - 1].s;
      this.s = Math.min(end, this.s + v * dt);
      // A detour drifts up to 200 m to the right of the route, and back again.
      const step = Math.max(v, 5) * 0.7 * dt;
      this.side = this.detour ? Math.min(200, this.side + step) : Math.max(0, this.side - step);
      this.#sendFix(v);
      if (this.s >= end) this.#end();
    } else {
      const pts = this.engine.points, limit = pts.length > 1 ? this.limit ?? pts[pts.length - 1].m : Infinity;
      this.engine.ingestDistance(Math.max(0, Math.min(v * dt, limit - this.engine.total)), { speed: v });
      if (this.engine.total >= limit) this.#end();
    }
  }
  #end() { this.pause(); this.onEnd(); }

  #sendFix(speed) {
    let i = 0;
    while (i < this.line.length - 2 && this.line[i + 1].s <= this.s) i++;
    const a = this.line[i], b = this.line[i + 1], f = b.s > a.s ? (this.s - a.s) / (b.s - a.s) : 0;
    const course = bearing(a, b), right = (course + 90) * Math.PI / 180;
    const lat = a.lat + (b.lat - a.lat) * f, lon = a.lon + (b.lon - a.lon) * f;
    this.time = Math.max(Date.now(), (this.time ?? 0) + 1);    // never twice the same: that would be an old fix
    this.engine.ingestFix({
      lat: lat + this.side * Math.cos(right) / 111195,
      lon: lon + this.side * Math.sin(right) / (111195 * Math.cos(lat * Math.PI / 180)),
      accuracy: 5, speed, heading: speed ? course : null, time: this.time,
    });
  }
}
