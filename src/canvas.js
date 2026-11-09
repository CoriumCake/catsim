/* CatSim — diagram canvas: parts, wires, pan/zoom, selection, wiring. */
import { DEFS } from './components.js';
import { breadboardContacts, snapToBreadboard } from './contacts.js';
import { pinPlacement, placeTransform } from './rotation.ts';
import { esc } from './util.ts';
import { RouteGrid, roundedPath } from './router.ts';
const SVGNS = 'http://www.w3.org/2000/svg';

/** A printed name for every pin, outside the part, so a child can read it without hovering. Pins on the top and
 * bottom edges get their names turned to run vertically, so neighbouring pins don't overlap. */
export function pinLabelsSvg(d) {
  return d.pins.map((p) => {
    const t = esc(p.label ?? p.id), x = p.x, y = p.y;
    if (p.dir === 'l') return `<text class="cs-pin-lbl" x="${x - 7}" y="${y}" text-anchor="end" dominant-baseline="central">${t}</text>`;
    if (p.dir === 'r') return `<text class="cs-pin-lbl" x="${x + 7}" y="${y}" text-anchor="start" dominant-baseline="central">${t}</text>`;
    if (p.dir === 't') return `<text class="cs-pin-lbl" transform="translate(${x} ${y - 7}) rotate(-90)" text-anchor="start" dominant-baseline="central">${t}</text>`;
    return `<text class="cs-pin-lbl" transform="translate(${x} ${y + 7}) rotate(90)" text-anchor="start" dominant-baseline="central">${t}</text>`;
  }).join('');
}
const DIRS = { l: [-1, 0], r: [1, 0], t: [0, -1], b: [0, 1] };
const WIRE_COLORS = ['#2ecc71', '#3d8bff', '#f39c12', '#b06cff', '#ffd60a', '#1abc9c', '#ff6b9a', '#e8eaed'];

class Canvas {
  constructor(app, svg) {
    this.app = app; this.svg = svg;
    this.vp = svg.querySelector('#cs-viewport');
    this.grid = svg.querySelector('#cs-grid');
    this.wiresG = svg.querySelector('#cs-wires');
    this.compsG = svg.querySelector('#cs-comps');
    this.temp = svg.querySelector('#cs-temp');
    this.view = { x: 0, y: 0, k: 1 };
    this.sel = null; this.wireStart = null; this.drag = null; this.pan = null; this.pressing = null;
    this.cache = new Map();
    this.bind();
  }

  get project() { return this.app.project; }
  def(c) { return DEFS[c.type]; }

  toLocal(e) {
    const r = this.svg.getBoundingClientRect();
    return { x: (e.clientX - r.left - this.view.x) / this.view.k, y: (e.clientY - r.top - this.view.y) / this.view.k };
  }

  applyView() {
    const { x, y, k } = this.view;
    this.vp.setAttribute('transform', `translate(${x} ${y}) scale(${k})`);
    this.grid.setAttribute('patternTransform', `translate(${x} ${y}) scale(${k})`);
    this.app.onZoom(k);
  }

  zoomAt(factor, cx, cy) {
    const k = Math.min(3, Math.max(0.25, this.view.k * factor));
    const f = k / this.view.k;
    this.view.x = cx - (cx - this.view.x) * f; this.view.y = cy - (cy - this.view.y) * f; this.view.k = k;
    this.applyView();
  }

  zoomCenter(factor) { const r = this.svg.getBoundingClientRect(); this.zoomAt(factor, r.width / 2, r.height / 2); }

  fit() {
    const cs = this.project.components; if (!cs.length) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const c of cs) { const d = this.def(c); if (!d) continue; x0 = Math.min(x0, c.x); y0 = Math.min(y0, c.y); x1 = Math.max(x1, c.x + d.w); y1 = Math.max(y1, c.y + d.h); }
    const r = this.svg.getBoundingClientRect(); const pad = 50;
    if (r.width < 50 || r.height < 50) return;
    const k = Math.min(1.6, Math.max(0.3, Math.min((r.width - pad * 2) / (x1 - x0), (r.height - pad * 2) / (y1 - y0))));
    this.view = { k, x: (r.width - (x1 - x0) * k) / 2 - x0 * k, y: (r.height - (y1 - y0) * k) / 2 - y0 * k };
    this.applyView();
  }

  centerPoint() {
    const r = this.svg.getBoundingClientRect();
    return { x: (r.width / 2 - this.view.x) / this.view.k, y: (r.height / 2 - this.view.y) / this.view.k };
  }

  pinPos(ref) {
    const [id, pid] = ref.split(':');
    const c = this.project.components.find((x) => x.id === id); if (!c) return null;
    const d = this.def(c), p = d.pins.find((x) => x.id === pid); if (!p) return null;
    return { ...pinPlacement(d, c, p), pin: p, comp: c };
  }

  wirePath(a, b) {
    const dist = Math.hypot(b.x - a.x, b.y - a.y);
    const d = Math.min(110, Math.max(18, dist * 0.42));
    const da = DIRS[a.dir] || [0, 0]; const db = DIRS[b.dir] || [0, 0];
    return `M${a.x} ${a.y} C${a.x + da[0] * d} ${a.y + da[1] * d} ${b.x + db[0] * d} ${b.y + db[1] * d} ${b.x} ${b.y}`;
  }

  wireColor(w, i) {
    if (w.color) return w.color;
    const kinds = [w.from, w.to].map((r) => { const p = this.pinPos(r); return p && (p.pin.kind || (/^GND/.test(p.pin.id) ? 'gnd' : /^(VCC|V\+)$/.test(p.pin.id) ? 'vcc' : '')); });
    if (kinds.includes('gnd')) return '#5c6370';
    if (kinds.includes('vcc')) return '#ff4d4d';
    return WIRE_COLORS[i % 6];
  }

  /** A click on a pin (in 2D or 3D): start a wire, finish one, or cancel the one started from that pin. */
  clickPin(ref) {
    if (!this.wireStart) this.startWire(ref);
    else if (this.wireStart === ref) this.cancelWire();
    else { const from = this.wireStart; this.cancelWire(); this.app.addWire(from, ref); }
  }

  /** A part was dragged and let go (in 2D or 3D): legs drop into breadboard holes, then the project is saved. */
  endMove(c) {
    const s = snapToBreadboard(this.project, DEFS, c);
    if (s) { c.x = s.x; c.y = s.y; this.updateComp(c); }
    this.app.changed({ structure: false });
    if (this.project.components.some((x) => x.type === 'breadboard')) this.renderAll();
  }

  // ---------- rendering ----------
  renderAll() {
    this.cache.clear();
    this.compsG.textContent = '';
    const connected = new Set([...this.project.wires.flatMap((w) => [w.from, w.to]), ...breadboardContacts(this.project, DEFS).flat()]);
    // breadboards underneath, so parts plugged into them stay visible
    for (const c of [...this.project.components].sort((a, b) => (a.type === 'breadboard' ? 0 : 1) - (b.type === 'breadboard' ? 0 : 1))) {
      const d = this.def(c); if (!d) continue;
      const g = document.createElementNS(SVGNS, 'g');
      g.setAttribute('class', `cs-comp${d.interactive ? ' cs-interactive' : ''}`);
      g.dataset.id = c.id;
      g.setAttribute('transform', placeTransform(d, c));
      let pins = '';
      for (const p of d.pins) {
        const key = `${c.id}:${p.id}`;
        pins += `<g class="cs-pin${connected.has(key) ? ' cs-connected' : ''}" data-ref="${esc(key)}"><circle cx="${p.x}" cy="${p.y}" r="7" class="cs-pin-hit"/><rect x="${p.x - 3}" y="${p.y - 3}" width="6" height="6" rx="1.2" class="cs-pin-dot"/><title>${esc(p.title || p.label)}</title></g>`;
      }
      // parts that already print their own pin names (chips, boards, the LCDs…) set pinLabels: false
      const labels = d.pinLabels !== false && !d.board && !d.dip && !d.noPinHeaders ? pinLabelsSvg(d) : '';
      g.innerHTML = `<rect class="cs-sel" x="-6" y="-6" width="${d.w + 12}" height="${d.h + 12}" rx="6"/><g class="cs-body"></g><text class="cs-id" x="${d.w / 2}" y="${d.h + 16}">${esc(c.id)}</text><g class="cs-pins">${pins}</g><g class="cs-pin-labels">${labels}</g>`;
      this.compsG.appendChild(g);
    }
    this.renderWires();
    this.renderDynamic(true);
    this.renderSelection();
  }

  /** Tidy style: orthogonal routes around parts, shortest wires first so long ones detour around them. */
  routeAll() {
    const parts = this.project.components.map((c) => { const d = this.def(c); return d ? { x: c.x, y: c.y, w: d.w, h: d.h } : null; }).filter(Boolean);
    const grid = new RouteGrid(parts);
    const ends = this.project.wires.map((w) => [w, this.pinPos(w.from), this.pinPos(w.to)]).filter(([, a, b]) => a && b);
    ends.sort((p, q) => (Math.abs(p[1].x - p[2].x) + Math.abs(p[1].y - p[2].y)) - (Math.abs(q[1].x - q[2].x) + Math.abs(q[1].y - q[2].y)));
    const routes = new Map();
    for (const [w, a, b] of ends) {
      const pts = grid.route(a, b);
      if (pts) { grid.occupy(pts); routes.set(w.id, roundedPath(pts)); }
    }
    return routes;
  }

  /** Coalesce wire redraws to one per frame (routing is heavier than drawing curves). */
  scheduleWires() {
    if (this._wiresQueued) return;
    this._wiresQueued = true;
    requestAnimationFrame(() => { this._wiresQueued = false; this.renderWires(); });
  }

  renderWires() {
    let html = '';
    const routes = this.project.wireStyle === 'tidy' ? this.routeAll() : null;
    this.project.wires.forEach((w, i) => {
      const a = this.pinPos(w.from), b = this.pinPos(w.to);
      if (!a || !b) return;
      const d = (routes && routes.get(w.id)) || this.wirePath(a, b); const col = this.wireColor(w, i);
      const sel = this.sel && this.sel.kind === 'wire' && this.sel.id === w.id;
      html += `<g class="cs-wire${sel ? ' cs-selected' : ''}" data-id="${esc(w.id)}"><path d="${d}" class="cs-wire-hit"/><path d="${d}" class="cs-wire-under"/><path d="${d}" class="cs-wire-line" stroke="${esc(col)}"/></g>`;
    });
    this.wiresG.innerHTML = html;
  }

  renderDynamic(force) {
    const sim = this.app.sim;
    for (const g of this.compsG.children) {
      const c = this.project.components.find((x) => x.id === g.dataset.id); if (!c) continue;
      const d = this.def(c);
      let svg;
      try { svg = d.render(c, d.state ? d.state(c, sim) : {}); } catch (e) { console.error(e); continue; }
      if (!force && this.cache.get(c.id) === svg) continue;
      this.cache.set(c.id, svg);
      g.querySelector('.cs-body').innerHTML = svg;
    }
  }

  updateComp(c) {
    const g = this.compsG.querySelector(`.cs-comp[data-id="${CSS.escape(c.id)}"]`);
    if (g) g.setAttribute('transform', placeTransform(this.def(c), c));
  }

  renderSelection() {
    for (const g of this.compsG.children) g.classList.toggle('cs-selected', !!(this.sel && this.sel.kind === 'comp' && this.sel.id === g.dataset.id));
    for (const g of this.wiresG.children) g.classList.toggle('cs-selected', !!(this.sel && this.sel.kind === 'wire' && this.sel.id === g.dataset.id));
    this.app.onSelection(this.sel);
  }

  select(sel) { this.sel = sel; this.renderSelection(); }

  // ---------- wiring ----------
  startWire(ref) {
    this.wireStart = ref;
    this.svg.classList.add('cs-wiring');
    this.compsG.querySelectorAll(`.cs-pin[data-ref="${CSS.escape(ref)}"]`).forEach((p) => p.classList.add('cs-active'));
    this.app.hint(`Wiring from <b>${esc(ref)}</b> — click another pin to connect · <kbd>Esc</kbd> to cancel`);
  }

  cancelWire() {
    this.wireStart = null; this.temp.setAttribute('d', '');
    this.svg.classList.remove('cs-wiring');
    this.compsG.querySelectorAll('.cs-pin.cs-active').forEach((p) => p.classList.remove('cs-active'));
    this.app.hint('');
  }

  // ---------- events ----------
  bind() {
    const svg = this.svg;
    svg.addEventListener('pointerdown', (e) => this.onDown(e));
    window.addEventListener('pointermove', (e) => this.onMove(e));
    window.addEventListener('pointerup', (e) => this.onUp(e));
    window.addEventListener('pointercancel', (e) => { this.touchUp(e); this.onUp(e); });
    svg.addEventListener('wheel', (e) => {
      e.preventDefault();
      const r = svg.getBoundingClientRect();
      this.zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX - r.left, e.clientY - r.top);
    }, { passive: false });
    svg.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
    svg.addEventListener('drop', (e) => {
      e.preventDefault();
      const type = e.dataTransfer.getData('text/catsim-part'); if (!type) return;
      const p = this.toLocal(e); const d = DEFS[type];
      this.app.addComponent(type, p.x - d.w / 2, p.y - d.h / 2);
    });
  }

  /** Two fingers pinch to zoom around their midpoint (phones and tablets). One finger still drags or pans. */
  touchDown(e) {
    this.touches = this.touches || new Map();
    this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.touches.size === 2) {
      this.drag = null; this.pan = null; this.pressing = null;
      const [a, b] = [...this.touches.values()];
      this.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, k: this.view.k, mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, view: { ...this.view } };
    }
  }

  touchMove(e) {
    if (!this.touches || !this.touches.has(e.pointerId)) return false;
    this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.touches.size >= 2 && this.pinch) {
      const [a, b] = [...this.touches.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y) || 1, mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const k = Math.min(3, Math.max(0.25, this.pinch.k * d / this.pinch.d));
      const r = this.svg.getBoundingClientRect();
      // the diagram point that was under the starting midpoint stays under the moving midpoint
      const wx = (this.pinch.mid.x - r.left - this.pinch.view.x) / this.pinch.view.k, wy = (this.pinch.mid.y - r.top - this.pinch.view.y) / this.pinch.view.k;
      this.view = { k, x: mid.x - r.left - wx * k, y: mid.y - r.top - wy * k };
      this.applyView();
    }
    return true;
  }

  touchUp(e) {
    if (!this.touches || !this.touches.delete(e.pointerId)) return false;
    if (this.touches.size < 2) this.pinch = null;
    return true;
  }

  onDown(e) {
    if (e.pointerType === 'touch') { this.touchDown(e); if (this.touches.size > 1) return; }
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const pin = e.target.closest('.cs-pin');
    const wire = e.target.closest('.cs-wire');
    const comp = e.target.closest('.cs-comp');
    if (pin) {
      e.stopPropagation();
      this.clickPin(pin.dataset.ref);
      return;
    }
    if (this.wireStart) { this.cancelWire(); }
    if (wire) { this.select({ kind: 'wire', id: wire.dataset.id }); return; }
    if (comp) {
      const c = this.project.components.find((x) => x.id === comp.dataset.id);
      const d = this.def(c);
      this.select({ kind: 'comp', id: c.id });
      if (this.app.sim.running && d.interactive === 'press') {
        this.pressing = c.id; this.pressKey = undefined; this.app.sim.setPressed(c.id, true); this.renderDynamic();
        return;
      }
      if (this.app.sim.running && d.interactive === 'toggle') { // slide switch: a click flips it
        c.props.on = !c.props.on; this.app.sim.syncProject(); this.app.save(); this.renderDynamic(); this.app.onSelection(this.sel);
        return;
      }
      if (this.app.sim.running && d.interactive === 'keys') { // keypad / remote: which key was clicked
        const p = this.toLocal(e); const key = d.keyAt(c, p.x - c.x, p.y - c.y);
        if (key) { this.pressing = c.id; this.pressKey = key; this.app.sim.setPressed(c.id, true, key); this.renderDynamic(); return; }
      }
      const p = this.toLocal(e);
      this.drag = { c, dx: p.x - c.x, dy: p.y - c.y, sx: e.clientX, sy: e.clientY, moved: false };
      svg_capture(this.svg, e);
      return;
    }
    this.select(null);
    this.pan = { sx: e.clientX, sy: e.clientY, vx: this.view.x, vy: this.view.y };
    this.svg.classList.add('cs-panning');
    svg_capture(this.svg, e);
  }

  onMove(e) {
    if (this.touchMove(e) && this.touches.size > 1) return;
    if (this.wireStart) {
      const a = this.pinPos(this.wireStart); const p = this.toLocal(e);
      if (a) this.temp.setAttribute('d', this.wirePath(a, { x: p.x, y: p.y, dir: '' }));
    }
    if (this.drag) {
      const dr = this.drag;
      if (!dr.moved && Math.hypot(e.clientX - dr.sx, e.clientY - dr.sy) < 3) return;
      dr.moved = true;
      const p = this.toLocal(e);
      dr.c.x = Math.round((p.x - dr.dx) / 5) * 5; dr.c.y = Math.round((p.y - dr.dy) / 5) * 5;
      this.updateComp(dr.c); this.scheduleWires();
    } else if (this.pan) {
      this.view.x = this.pan.vx + (e.clientX - this.pan.sx);
      this.view.y = this.pan.vy + (e.clientY - this.pan.sy);
      this.applyView();
    }
  }

  onUp(e) {
    if (e && e.pointerType === 'touch') { const pinching = !!this.pinch; this.touchUp(e); if (pinching) return; }
    if (this.pressing) { this.app.sim.setPressed(this.pressing, false, this.pressKey); this.pressing = null; this.pressKey = undefined; this.renderDynamic(); }
    if (this.drag) {
      if (this.drag.moved) this.endMove(this.drag.c);
      this.drag = null;
    }
    if (this.pan) { this.pan = null; this.svg.classList.remove('cs-panning'); }
  }
}

function svg_capture(svg, e) { try { svg.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ } }

export { WIRE_COLORS, Canvas };
