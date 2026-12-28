// A small map drawn from the area files, so it works with no signal. Drag to move, pinch or scroll to zoom.
import { MILE, metres } from './engine.js';

const LOOK = [{ color: '#3a3933', width: .8 }, { color: '#4f7a5b', width: 1.5 }, { color: '#4a4840', width: 1.2 }, { color: '#6b6656', width: 1.9 }, { color: '#8a7d5e', width: 2.8 }];
const merc = lat => Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360)) * 180 / Math.PI;
const back = y => (Math.atan(Math.exp(y * Math.PI / 180)) - Math.PI / 4) * 360 / Math.PI;

export class RouteMap {
  /** roads(box, fine) returns the roads to draw. onTap gets { lat, lon, at, metres }: the nearest point of the route. */
  constructor(canvas, { roads, onTap }) {
    Object.assign(this, { canvas, roads, onTap, points: [], marks: [], here: null, base: null, x: 0, y: 0, scale: 1 });
    this.touches = new Map();
    canvas.style.touchAction = 'none';
    canvas.addEventListener('pointerdown', e => this.down(e));
    canvas.addEventListener('pointermove', e => this.move(e));
    for (const end of ['pointerup', 'pointercancel']) canvas.addEventListener(end, e => this.up(e));
    canvas.addEventListener('wheel', e => { e.preventDefault(); this.zoom(Math.exp(-e.deltaY / 300), e.offsetX, e.offsetY); }, { passive: false });
    this.watch = new ResizeObserver(() => this.resize());
    this.watch.observe(canvas);
  }
  close() { this.watch.disconnect(); this.closed = true; }

  resize() {
    const { clientWidth: w, clientHeight: h } = this.canvas, d = devicePixelRatio || 1;
    if (!w || w === this.w && h === this.h) return;
    [this.w, this.h] = [w, h];
    this.canvas.width = w * d; this.canvas.height = h * d;
    this.fit();
  }

  /** Show a route, all of it in view. */
  show(points) { this.points = points; this.marks = []; this.base = null; this.fit(); }
  fit(points = this.points) {
    if (!this.w || !points.length) return;
    const lon = points.map(p => p[1]), lat = points.map(p => merc(p[0]));
    const [x0, x1, y0, y1] = [Math.min(...lon), Math.max(...lon), Math.min(...lat), Math.max(...lat)];
    [this.x, this.y] = [(x0 + x1) / 2, (y0 + y1) / 2];
    this.scale = Math.min((this.w - 48) / Math.max(x1 - x0, .002), (this.h - 56) / Math.max(y1 - y0, .002));
    this.draw();
  }

  px(lat, lon) { return [(lon - this.x) * this.scale + this.w / 2, this.h / 2 - (merc(lat) - this.y) * this.scale]; }
  at(px, py) { return [back(this.y + (this.h / 2 - py) / this.scale), this.x + (px - this.w / 2) / this.scale]; }
  view(grow = 0) {
    const [n, w] = this.at(-this.w * grow, -this.h * grow), [s, e] = this.at(this.w * (1 + grow), this.h * (1 + grow));
    return [w, s, e, n];
  }

  // ---------- fingers ----------

  down(e) { this.canvas.setPointerCapture?.(e.pointerId); this.touches.set(e.pointerId, [e.offsetX, e.offsetY]); if (this.touches.size === 1) this.moved = 0; else this.moved = 99; }
  move(e) {
    const old = this.touches.get(e.pointerId);
    if (!old) return;
    const now = [e.offsetX, e.offsetY], other = [...this.touches].find(([id]) => id !== e.pointerId)?.[1];
    this.touches.set(e.pointerId, now);
    this.moved += Math.hypot(now[0] - old[0], now[1] - old[1]);
    if (other) {
      const gap = p => Math.max(20, Math.hypot(p[0] - other[0], p[1] - other[1]));
      this.x -= (now[0] - old[0]) / 2 / this.scale; this.y += (now[1] - old[1]) / 2 / this.scale;
      this.zoom(gap(now) / gap(old), (now[0] + other[0]) / 2, (now[1] + other[1]) / 2);
    } else if (this.moved > 6) { this.x -= (now[0] - old[0]) / this.scale; this.y += (now[1] - old[1]) / this.scale; this.draw(); }
  }
  up(e) {
    const was = this.touches.delete(e.pointerId);
    if (!was || e.type !== 'pointerup' || this.moved > 6 || !this.points.length || !this.onTap) return;
    const [lat, lon] = this.at(e.offsetX, e.offsetY);
    let best = Infinity, at = 0;
    this.points.forEach((p, i) => { const d = metres(lat, lon, p[0], p[1]); if (d < best) { best = d; at = i; } });
    this.onTap({ lat, lon, at, metres: best, near: best * this.scale / 111320 / Math.cos(lat * Math.PI / 180) < 30 });
  }
  zoom(by, px, py) {
    const scale = Math.max(1200, Math.min(9e5, this.scale * by)), k = 1 / this.scale - 1 / scale;
    this.x += (px - this.w / 2) * k; this.y += (this.h / 2 - py) * k;
    this.scale = scale;
    this.draw();
  }

  // ---------- drawing ----------

  draw() { if (!this.queued) { this.queued = true; requestAnimationFrame(() => { this.queued = false; if (!this.closed && this.w) this.paint(); }); } }

  async load() {
    const v = this.view(), fine = this.scale > 24000, b = this.base?.box;
    if (this.loading || b && this.base.fine === fine && v[0] > b[0] && v[1] > b[1] && v[2] < b[2] && v[3] < b[3]) return;
    this.loading = true;
    try { this.base = await this.roads(this.view(.6), fine); } catch { this.base ||= { box: [-180, -90, 180, 90], fine, looks: [], names: [] }; }
    this.loading = false;
    this.draw();
  }

  line(c, points, from = 0, to = points.length) {
    c.beginPath();
    for (let i = from; i < to; i++) { const [x, y] = this.px(points[i][0], points[i][1]); i === from ? c.moveTo(x, y) : c.lineTo(x, y); }
  }

  paint() {
    this.load();
    const c = this.canvas.getContext('2d'), d = devicePixelRatio || 1, grow = Math.max(.7, Math.min(2.6, this.scale / 22000));
    c.setTransform(d, 0, 0, d, 0, 0);
    c.fillStyle = '#1a1916'; c.fillRect(0, 0, this.w, this.h);
    c.lineCap = c.lineJoin = 'round';
    if (this.base) {
      const [bx, by] = this.base.box;
      this.base.looks.forEach((lines, n) => {
        c.strokeStyle = LOOK[n].color; c.lineWidth = LOOK[n].width * grow;
        c.beginPath();
        for (const l of lines) for (let i = 0; i < l.length; i += 2) { const [x, y] = this.px(by + l[i + 1], bx + l[i]); i ? c.lineTo(x, y) : c.moveTo(x, y); }
        c.stroke();
      });
    }
    const p = this.points;
    if (p.length) {
      this.line(c, p); c.strokeStyle = '#141413'; c.lineWidth = 7; c.stroke();
      c.strokeStyle = '#D97757'; c.lineWidth = 4; c.stroke();
    }
    for (const m of this.marks) { this.line(c, p, m.from, m.to + 1); c.strokeStyle = m.rule === 'like' ? '#7fb58c' : m.rule === 'avoid' ? '#e5484d' : '#FAF9F5'; c.lineWidth = 6; c.stroke(); }
    this.names(c);
    if (p.length) this.signs(c, p);
    if (this.here) { const [x, y] = this.px(...this.here); c.beginPath(); c.arc(x, y, 7, 0, 7); c.fillStyle = '#4c9be8'; c.fill(); c.lineWidth = 2.5; c.strokeStyle = '#fff'; c.stroke(); }
  }

  /** Arrows for the direction, a number at each mile, and the start. */
  signs(c, p) {
    let run = 0, mile = 1, arrow = 40;
    const every = 110 / this.scale * 111320 * Math.cos(p[0][0] * Math.PI / 180), long = p.length > 1, spots = [];
    for (let i = 1; long && i < p.length; i++) {
      run += metres(p[i - 1][0], p[i - 1][1], p[i][0], p[i][1]);
      const [x, y] = this.px(p[i][0], p[i][1]);
      if (run > arrow) {
        const [a, b] = this.px(p[i - 1][0], p[i - 1][1]), t = Math.atan2(y - b, x - a);
        c.save(); c.translate(x, y); c.rotate(t); c.beginPath(); c.moveTo(-3, -4); c.lineTo(3, 0); c.lineTo(-3, 4); c.strokeStyle = '#FAF9F5'; c.lineWidth = 1.8; c.stroke(); c.restore();
        arrow = run + every;
      }
      if (run >= mile * MILE) { spots.push([x, y, mile]); mile++; }
    }
    c.font = '600 11px Inter, system-ui, sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
    const kept = [];
    for (const [x, y, n] of spots) {
      if (kept.some(k => Math.hypot(k[0] - x, k[1] - y) < 22)) continue;
      kept.push([x, y]);
      c.beginPath(); c.arc(x, y, 9, 0, 7); c.fillStyle = '#FAF9F5'; c.fill(); c.fillStyle = '#141413'; c.fillText(n, x, y + .5);
    }
    const [x, y] = this.px(p[0][0], p[0][1]);
    c.beginPath(); c.arc(x, y, 7, 0, 7); c.fillStyle = '#141413'; c.fill(); c.lineWidth = 3; c.strokeStyle = '#FAF9F5'; c.stroke();
  }

  names(c) {
    if (!this.base || this.scale < 6000) return;
    c.font = '500 10.5px Inter, system-ui, sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle'; c.lineWidth = 3; c.strokeStyle = '#1a1916'; c.fillStyle = '#A8A59B';
    const taken = [];
    for (const n of this.base.names) {
      const [x, y] = this.px(n.lat, n.lon), w = n.text.length * 5.6;
      if (x < w / 2 || x > this.w - w / 2 || y < 8 || y > this.h - 8 || taken.some(t => Math.abs(t[0] - x) < (t[2] + w) / 2 + 8 && Math.abs(t[1] - y) < 16)) continue;
      taken.push([x, y, w]);
      c.strokeText(n.text, x, y); c.fillText(n.text, x, y);
      if (taken.length > 16) break;
    }
  }
}
