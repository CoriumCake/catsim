/* CatSim — 3D view of the circuit (Three.js, loaded on first use).
 * Read-only mirror of the 2D diagram: 2D (x, y) maps to 3D (x, z) with Y up, 1 unit = 1 px.
 * Live state (LEDs, servo, LCD, buzzer…) comes from the same def.state() the 2D canvas uses. */
import { DEFS, LED_COLORS } from './components.js';
import { breadboardContacts } from './contacts.js';
import { footprint } from './rotation.ts';
const DIRS = { l: [-1, 0], r: [1, 0], t: [0, -1], b: [0, 1] };
const BTN_COLORS = { red: '#e5484d', blue: '#3d8bff', green: '#2fbf71', yellow: '#f5c518', black: '#30343c' };
const PIN_TOP = 10, DEG = Math.PI / 180;
// Heights in part units (1 unit = 0.254 mm). A circuit board is 1.6 mm thick.
// The ESP32 DevKit stands on its header pins: 6.1 mm of pin, the 2.54 mm plastic strip, then the board; the pins'
// short ends stand 1.4 mm proud of the top. The Uno rests on its solder joints (2 mm); its sockets are 8.5 mm tall.
const PCB_T = 6.3, ESP_PCB_Y0 = 34, ESP_PIN_TOP = ESP_PCB_Y0 + PCB_T + 5.5, UNO_PCB_Y0 = 8, UNO_SOCKET_TOP = UNO_PCB_Y0 + PCB_T + 33.5;

// Three.js is code-split: it is only downloaded the first time someone opens the 3D view.
let THREE = null, OrbitControls = null, RoomEnvironment = null, libPromise = null;
// Light levels, set by eye against photos of parts on a desk under a lamp.
const ENV_LIGHT = 0.55, HEMI_LIGHT = 1.1, SUN_LIGHT = 2.4;
// Parts that stand on their own wire legs, with no pin header: how high each leg rises before it meets the body.
// A wire to such a part meets its leg just above the bench (LEG_JOIN).
const LEGS = { led: 16, rgb_led: 16, capacitor: 4, npn: 12, pnp: 12, nmos: 12, ds18b20: 12, resistor: 9, diode: 9, button: 7, buzzer: 2, seg7: 2, opamp: 2, slide_switch: 2 };
const LEG_JOIN = 3, WIRE_R = 2.6; // a jumper wire's insulation is about 1.3 mm across
const legTop = (c, d) => (c.type in LEGS ? LEGS[c.type] : d.dip ? 2 : null);
const loadLibs = () => libPromise || (libPromise = Promise.all([import('three'), import('three/examples/jsm/controls/OrbitControls.js'), import('three/examples/jsm/environments/RoomEnvironment.js')])
  .then(([three, orbit, room]) => { THREE = three; OrbitControls = orbit.OrbitControls; RoomEnvironment = room.RoomEnvironment; })
  .catch((e) => { libPromise = null; throw e; }));

function canvasTex(w, h, draw) {
  const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
  draw(cv.getContext('2d'), w, h);
  const t = new THREE.CanvasTexture(cv); t.anisotropy = 8; t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

class View3D {
  constructor(app, stage) {
    this.app = app; this.stage = stage;
    this.active = false; this.dirty = true; this.ready = false;
    this.updaters = []; this.disp = []; this.picks = [];
    this.drag = null; this.linksDirty = false; this.overlayKey = ''; this.selBox = null; this.pendRing = null;
    this.camFitted = false;
  }

  // ---------- lifecycle ----------
  async show() {
    await loadLibs();
    if (!this.ready) this.init();
    this.active = true;
    this.el.hidden = false;
    this.resize();
    if (this.dirty) this.rebuild();
    if (!this.camFitted) this.fit();
    this.loop();
  }

  hide() {
    this.active = false;
    if (this.el) this.el.hidden = true;
    this.release();
  }

  init() {
    const T = THREE;
    this.renderer = new T.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    // Colours are authored in sRGB and lit in linear light; a neutral tone curve keeps them true under bright light.
    this.renderer.outputColorSpace = T.SRGBColorSpace;
    this.renderer.toneMapping = T.NeutralToneMapping; this.renderer.toneMappingExposure = 1;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = T.PCFSoftShadowMap;
    this.el = this.renderer.domElement;
    this.el.className = 'view3d';
    this.el.hidden = true;
    this.stage.insertBefore(this.el, this.stage.querySelector('.stage-tools'));

    this.scene = new T.Scene();
    this.scene.background = new T.Color('#fdf5e8');
    this.camera = new T.PerspectiveCamera(38, 1, 5, 20000);
    // A soft studio around the bench: it is what metal legs, pins and glossy plastic reflect.
    const pmrem = new T.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture; pmrem.dispose();
    this.scene.environmentIntensity = ENV_LIGHT;
    this.scene.add(new T.HemisphereLight(0xffffff, 0xd9cdb8, HEMI_LIGHT));
    const sun = this.sun = new T.DirectionalLight(0xfff6ea, SUN_LIGHT);
    sun.castShadow = true; sun.shadow.mapSize.set(2048, 2048); sun.shadow.bias = -0.0008; sun.shadow.normalBias = 0.6; sun.shadow.radius = 5;
    this.scene.add(sun, sun.target);
    this.root = new T.Group(); this.scene.add(this.root);

    this.glowTex = canvasTex(64, 64, (g) => {
      const r = g.createRadialGradient(32, 32, 0, 32, 32, 32);
      r.addColorStop(0, 'rgba(255,255,255,1)'); r.addColorStop(0.25, 'rgba(255,255,255,.55)'); r.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = r; g.fillRect(0, 0, 64, 64);
    });

    const c = this.controls = new OrbitControls(this.camera, this.el);
    c.enableDamping = true; c.dampingFactor = 0.12; c.screenSpacePanning = true;
    c.minPolarAngle = 0; c.maxPolarAngle = Math.PI; // full 360°: look under the boards too c.minDistance = 60; c.maxDistance = 4000;

    this.ray = new T.Raycaster(); this.ptr = new T.Vector2(); this.ground = new T.Plane(new T.Vector3(0, 1, 0), 0);
    this.el.addEventListener('pointerdown', (e) => this.onDown(e), true); // capture: runs before the camera's own handler, so a dragged part doesn't also orbit
    window.addEventListener('pointerup', (e) => this.onUp(e));
    window.addEventListener('pointercancel', () => { this.drag = null; this.release(); });
    this.el.addEventListener('pointermove', (e) => this.onMove(e));
    this.el.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
    this.el.addEventListener('drop', (e) => {
      e.preventDefault();
      const type = e.dataTransfer.getData('text/catsim-part'); if (type) this.app.addComponent(type);
    });
    new ResizeObserver(() => this.resize()).observe(this.stage);
    this.ready = true;
  }

  resize() {
    if (!this.renderer) return;
    const w = this.stage.clientWidth, h = this.stage.clientHeight;
    if (w < 2 || h < 2) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h; this.camera.updateProjectionMatrix();
  }

  loop() {
    if (!this.active || this._raf) return;
    const tick = () => {
      this._raf = 0;
      if (!this.active) return;
      if (this.dirty && !this.drag) this.rebuild();
      if (this.linksDirty) { this.linksDirty = false; this.linkRefresh(); }
      this.syncOverlay();
      this.update();
      this.controls.update();
      this.seeThrough();
      this.renderer.render(this.scene, this.camera);
      this._raf = requestAnimationFrame(tick);
    };
    this._raf = requestAnimationFrame(tick);
  }

  // ---------- camera ----------
  bounds() {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const c of this.app.project.components) {
      const d = DEFS[c.type]; if (!d) continue;
      const f = footprint(d, c.rot);
      x0 = Math.min(x0, c.x); z0 = Math.min(z0, c.y); x1 = Math.max(x1, c.x + f.w); z1 = Math.max(z1, c.y + f.h);
    }
    if (x0 === Infinity) return { x0: 0, z0: 0, x1: 300, z1: 300 };
    return { x0, z0, x1, z1 };
  }

  fit() {
    if (!this.ready) return;
    const b = this.bounds();
    const cx = (b.x0 + b.x1) / 2, cz = (b.z0 + b.z1) / 2;
    const span = Math.max(b.x1 - b.x0, (b.z1 - b.z0) * this.camera.aspect, 200);
    const dist = (span / 2) / Math.tan((this.camera.fov / 2) * DEG) / Math.max(1, this.camera.aspect) * 1.25 + 120;
    const elev = 52 * DEG;
    this.controls.target.set(cx, 0, cz);
    this.camera.position.set(cx, Math.sin(elev) * dist, cz + Math.cos(elev) * dist);
    this.controls.update();
    this.camFitted = true;
  }

  // From below, fade the cutting mat to glass and hide the shadow floor so the PCB backs are visible.
  seeThrough() {
    if (!this.matMesh) return;
    const below = this.camera.position.y < 0;
    const m = this.matMesh.material, want = below ? 0.18 : 1;
    if (Math.abs(m.opacity - want) > 0.005) m.opacity += (want - m.opacity) * 0.2; else m.opacity = want;
    m.depthWrite = m.opacity > 0.95;
    this.floorMesh.visible = !below;
  }

  zoom(f) {
    if (!this.ready) return;
    const t = this.controls.target, p = this.camera.position;
    const v = p.clone().sub(t).multiplyScalar(1 / f);
    const len = Math.min(this.controls.maxDistance, Math.max(this.controls.minDistance, v.length()));
    p.copy(t).add(v.setLength(len));
  }

  // ---------- building blocks ----------
  mat(color, extra = {}) {
    const m = new THREE.MeshStandardMaterial({ color, roughness: 0.6, metalness: 0.05, ...extra });
    this.disp.push(m); if (m.map) this.disp.push(m.map);
    return m;
  }
  geo(g) { this.disp.push(g); return g; }
  mesh(geo, mat, parent, x = 0, y = 0, z = 0, shadow = true) {
    const m = new THREE.Mesh(this.geo(geo), mat);
    m.position.set(x, y, z); m.castShadow = shadow; m.receiveShadow = true;
    parent.add(m); return m;
  }
  // box by its footprint in part-local 2D coords: (x, z) top-left, size w×d, from y0 to y1
  box(g, x, z, w, d, y0, y1, mat) { return this.mesh(new THREE.BoxGeometry(w, y1 - y0, d), mat, g, x + w / 2, (y0 + y1) / 2, z + d / 2); }
  cyl(g, x, z, r, y0, y1, mat, seg = 24) { return this.mesh(new THREE.CylinderGeometry(r, r, y1 - y0, seg), mat, g, x, (y0 + y1) / 2, z); }
  rod(g, a, b, r, mat) { // thin cylinder between two local points
    const A = new THREE.Vector3(...a), B = new THREE.Vector3(...b);
    const m = this.mesh(new THREE.CylinderGeometry(r, r, A.distanceTo(B), 8), mat, g, 0, 0, 0, false);
    m.position.copy(A).add(B).multiplyScalar(0.5);
    m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), B.clone().sub(A).normalize());
    return m;
  }
  /** A circuit board: an outline (points in part-local x/z) with round holes through it, from y0 to y1. */
  pcb(g, pts, holes, y0, y1, mat) {
    const T = THREE, s = new T.Shape(pts.map(([x, z]) => new T.Vector2(x, -z)));
    for (const [x, z, r] of holes) { const h = new T.Path(); h.absarc(x, -z, r, 0, Math.PI * 2, true); s.holes.push(h); }
    const m = this.mesh(new T.ExtrudeGeometry(s, { depth: y1 - y0, bevelEnabled: false, curveSegments: 20 }), mat, g, 0, y0, 0);
    m.rotation.x = -Math.PI / 2;
    return m;
  }
  /** Printing on a board: a see-through picture laid on its top (or, with `under`, its bottom) face. `draw` gets a
   * canvas context scaled to part units; on the bottom face a point at z is drawn at row h - z. */
  print(g, w, h, y, draw, under = false) {
    const S = 8, t = this.tex(w * S, h * S, (x) => { x.scale(S, S); draw(x); });
    const m = this.mesh(new THREE.PlaneGeometry(w, h), this.mat('#ffffff', { map: t, transparent: true, depthWrite: false, roughness: 0.6 }), g, w / 2, y, h / 2, false);
    m.rotation.x = under ? Math.PI / 2 : -Math.PI / 2; m.raycast = () => {}; // (no depth: its clear parts must not hide what lies beyond the board's edge)
    return m;
  }
  /** A male pin header on a board: a plastic base with square gold pins, standing from y0. pts are [x, z]. */
  pinHeader(g, pts, y0, pinTop) {
    for (const [x, z] of pts) { this.box(g, x - 5, z - 5, 10, 10, y0, y0 + 10, this.M.header); this.box(g, x - 1.25, z - 1.25, 2.5, 2.5, y0 + 10, pinTop, this.M.gold); }
  }
  glow(g, x, y, z, size, color) {
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.glowTex, color, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false }));
    this.disp.push(s.material);
    s.position.set(x, y, z); s.scale.set(size, size, 1); s.raycast = () => {};
    g.add(s); return s;
  }
  tex(w, h, draw) { const t = canvasTex(w, h, draw); this.disp.push(t); return t; }
  // floor-level leg from a body point to a pin
  leg(g, x0, z0, x1, z1) { this.rod(g, [x0, 1, z0], [x1, 1, z1], 0.9, this.M.lead); }

  /** Top of a pin; `at` is the pin's place in the diagram (canvas.pinPos), which already includes any turn. */
  pinTop(at) {
    const c = at.comp, p = at.pin;
    if (c.type === 'esp32') return { x: c.x + p.x, y: ESP_PIN_TOP, z: c.y + p.y };
    if (c.type === 'uno') return { x: c.x + p.x, y: UNO_SOCKET_TOP, z: c.y + p.y }; // into the header sockets
    if (c.type === 'breadboard') return { x: at.x, y: BREADBOARD_H, z: at.y }; // the hole, on the top face: a target inside the block can't be clicked
    const d = DEFS[c.type];
    return { x: at.x, y: (legTop(c, d) === null ? PIN_TOP : LEG_JOIN) + ((this.lift && this.lift.get(c.id)) || 0), z: at.y };
  }

  // ---------- scene ----------
  clear() {
    for (const o of this.disp) o.dispose();
    this.disp = []; this.updaters = []; this.picks = [];
    while (this.root.children.length) this.root.remove(this.root.children[0]);
  }

  rebuild() {
    this.dirty = false; this.overlayKey = '';
    this.clear();
    const T = THREE;
    this.M = {
      lead: this.mat('#b9bec7', { metalness: 0.7, roughness: 0.35 }),
      gold: this.mat('#d8b24a', { metalness: 0.8, roughness: 0.3 }),
      header: this.mat('#1b1d22', { roughness: 0.8 }),
      metal: this.mat('#c9ced6', { metalness: 0.75, roughness: 0.3 }),
    };
    const P = this.app.project;

    // cutting mat under the parts + soft shadow catcher around it
    const b = this.bounds(); const pad = 90;
    const mw = b.x1 - b.x0 + pad * 2, md = b.z1 - b.z0 + pad * 2;
    const grid = this.tex(128, 128, (g) => {
      g.fillStyle = '#2a5a48'; g.fillRect(0, 0, 128, 128);
      g.strokeStyle = 'rgba(255,255,255,.14)'; g.lineWidth = 1.5; g.strokeRect(0, 0, 128, 128);
      g.strokeStyle = 'rgba(255,255,255,.06)'; g.lineWidth = 1;
      for (let i = 32; i < 128; i += 32) { g.beginPath(); g.moveTo(i, 0); g.lineTo(i, 128); g.moveTo(0, i); g.lineTo(128, i); g.stroke(); }
    });
    grid.wrapS = grid.wrapT = T.RepeatWrapping; grid.repeat.set(mw / 80, md / 80);
    const mat = this.mesh(new T.BoxGeometry(mw, 2, md), this.mat('#ffffff', { map: grid, roughness: 0.95 }), this.root, (b.x0 + b.x1) / 2, -1, (b.z0 + b.z1) / 2, false);
    mat.userData.ground = true; this.matMesh = mat;
    mat.material.transparent = true; mat.renderOrder = -1; // drawn before every other see-through thing (LED domes, printing), so they show the mat behind them
    const floor = this.mesh(new T.PlaneGeometry(20000, 20000), (() => { const m = new T.ShadowMaterial({ opacity: 0.12 }); this.disp.push(m); return m; })(), this.root, 0, -2.01, 0, false);
    floor.rotation.x = -Math.PI / 2; this.floorMesh = floor; floor.renderOrder = -2;

    const cx = (b.x0 + b.x1) / 2, cz = (b.z0 + b.z1) / 2, r = Math.max(mw, md) / 2 + 60;
    this.sun.position.set(cx - r * 0.5, r * 1.6, cz - r * 0.35); this.sun.target.position.set(cx, 0, cz);
    Object.assign(this.sun.shadow.camera, { left: -r, right: r, top: r, bottom: -r, near: 1, far: r * 4 });
    this.sun.shadow.camera.updateProjectionMatrix();

    // parts plugged into a breadboard stand on top of it
    this.lift = new Map(breadboardContacts(P, DEFS).map(([a]) => [a.split(':')[0], BREADBOARD_H]));
    for (const c of P.components) {
      const d = DEFS[c.type]; if (!d) continue;
      // the part turns about the middle of its footprint; its drawing is built in a pivot group that is offset to match
      // the group is centred on the unturned part: its pivot holds the drawing, which turns about that centre
      const g = new T.Group(); g.position.set(c.x + d.w / 2, this.lift.get(c.id) || 0, c.y + d.h / 2); g.rotation.y = -(c.rot || 0) * DEG; g.userData.compId = c.id;
      const pivot = new T.Group(); pivot.position.set(-d.w / 2, 0, -d.h / 2); g.add(pivot); g.userData.pivot = pivot;
      this.root.add(g); this.picks.push(g);
      const build = this['build_' + c.type] || (d.dip ? this.build_dip : d.module ? this.build_sensor_module : null);
      if (build) build.call(this, pivot, c, d);
      const leg = legTop(c, d);
      // a part's own legs go straight down, into the breadboard hole under them; modules have a pin header instead
      if (leg !== null) for (const p of d.pins) this.cyl(pivot, p.x, p.y, 0.9, -9, leg, this.M.lead, 8);
      else if ((!d.board || c.type === 'esp32c3') && !d.noPinHeaders) for (const p of d.pins) {
        this.box(pivot, p.x - 2.5, p.y - 2.5, 5, 5, 0, 3.5, this.M.header);
        this.cyl(pivot, p.x, p.y, 0.9, 3.5, PIN_TOP, this.M.gold, 8);
      }
    }

    this.linkRefresh();
  }

  /** Pin targets and wires. Rebuilt on their own while a part is dragged, so the wires follow the pointer. */
  linkRefresh() {
    for (const o of this.root.children.slice()) if (o.userData.link) { this.root.remove(o); this.picks = this.picks.filter((x) => x !== o); }
    for (const o of this.linkDisp || []) o.dispose(); // what the previous links were made of
    const T = THREE, P = this.app.project, n0 = this.root.children.length, d0 = this.disp.length;
    // pins: an invisible target on each pin's top, so a click there starts or finishes a wire, as in 2D
    const hitMat = new T.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false });
    const hitGeo = new T.SphereGeometry(4.5, 10, 8); this.disp.push(hitMat, hitGeo);
    for (const c of P.components) {
      const d = DEFS[c.type]; if (!d) continue;
      for (const p of d.pins) {
        const ref = `${c.id}:${p.id}`, at = this.app.canvas.pinPos(ref); if (!at) continue;
        const q = this.pinTop(at), m = new T.Mesh(hitGeo, hitMat);
        m.position.set(q.x, q.y, q.z); m.userData.pinRef = ref; this.root.add(m); this.picks.push(m);
      }
    }

    // wires: each rises straight out of its pin on a short bare tip, then arches over to the other end
    P.wires.forEach((w, i) => {
      const pa = this.app.canvas.pinPos(w.from), pb = this.app.canvas.pinPos(w.to); if (!pa || !pb) return;
      const a = this.pinTop(pa), z = this.pinTop(pb), TIP = 5;
      const A = new T.Vector3(a.x, a.y + TIP, a.z), B = new T.Vector3(z.x, z.y + TIP, z.z);
      const dist = A.distanceTo(B), h = Math.min(62, Math.max(22, dist * 0.24)), lean = Math.min(26, dist * 0.16);
      const dir = B.clone().sub(A).setY(0); if (dir.lengthSq() > 0) dir.normalize();
      const curve = new T.CubicBezierCurve3(A,
        new T.Vector3(A.x + dir.x * lean, A.y + h, A.z + dir.z * lean),
        new T.Vector3(B.x - dir.x * lean, B.y + h, B.z - dir.z * lean), B);
      const m = this.mesh(new T.TubeGeometry(curve, Math.max(28, Math.round(dist / 5)), WIRE_R, 10, false),
        this.mat(this.app.canvas.wireColor(w, i), { roughness: 0.35, metalness: 0 }), this.root);
      m.userData.wireId = w.id; this.picks.push(m);
      for (const e of [a, z]) {
        this.cyl(this.root, e.x, e.z, 1.1, e.y - 3, e.y + TIP + 0.5, this.M.lead, 8).castShadow = false;
        this.mesh(new T.SphereGeometry(WIRE_R, 10, 8), m.material, this.root, e.x, e.y + TIP, e.z, false);
      }
    });
    for (const o of this.root.children.slice(n0)) o.userData.link = true;
    this.linkDisp = this.disp.splice(d0); // kept apart from the scene's own resources, so a drag doesn't pile them up
  }

  update() {
    const sim = this.app.sim;
    for (const u of this.updaters) {
      const c = u.c; const d = DEFS[c.type];
      let s = {};
      try { s = d.state ? d.state(c, sim) : {}; } catch (_) { /* part not ready */ }
      u.fn(s, c, sim);
    }
  }
  live(c, fn) { this.updaters.push({ c, fn }); }

  // ---------- parts ----------
  build_esp32(g, c, d) {
    // A DOIT ESP32 DevKit V1 (30 pins), 28.2 × 51.8 mm: the WROOM-32 module with its antenna at one end, the micro-USB
    // socket at the other with EN and BOOT beside it, the CP2102 USB chip and the 3.3 V regulator between them.
    // It stands on its two rows of header pins, as it does on a desk.
    const T = THREE, W = d.w, H = d.h, Y0 = ESP_PCB_Y0, Y1 = Y0 + PCB_T;
    const dark = this.mat('#1d2027', { roughness: 0.5 }), chipM = this.mat('#23262c', { roughness: 0.4 });
    const r = 4, corners = [[r, 0], [W - r, 0], [W, r], [W, H - r], [W - r, H], [r, H], [0, H - r], [0, r]];
    this.pcb(g, corners, d.holes.map(([x, z]) => [x, z, 5.5]), Y0, Y1, this.mat('#151b28', { roughness: 0.7 }));
    // pin headers: the plastic strip under the board, each pin from the desk up through its solder joint
    for (const x of [d.pins[0].x, d.pins[d.pins.length - 1].x]) this.box(g, x - 5, d.pins[0].y - 5, 10, 150, Y0 - 10, Y0, this.M.header);
    for (const p of d.pins) {
      this.box(g, p.x - 1.25, p.y - 1.25, 2.5, 2.5, 0, ESP_PIN_TOP, this.M.gold);
      this.mesh(new T.CylinderGeometry(1.6, 3.2, 2.4, 10), this.M.lead, g, p.x, Y1 + 1.2, p.y, false);
    }
    // WROOM-32 module (18 × 25.5 × 3.1 mm): its own thin board, the antenna trace, the metal can
    this.box(g, 20, 0, 71, 100, Y1, Y1 + 3.2, this.mat('#1f232d'));
    for (let i = 0; i < 14; i++) for (const x of [20, 91]) this.box(g, x - 1, 30 + i * 5 - 1.2, 2, 2.4, Y1, Y1 + 3.3, this.M.gold); // castellated pads
    const shieldTop = this.tex(252, 280, (x) => {
      const gr = x.createLinearGradient(0, 0, 252, 280); gr.addColorStop(0, '#e6e9ed'); gr.addColorStop(0.5, '#bcc2cb'); gr.addColorStop(1, '#d7dbe1');
      x.fillStyle = gr; x.fillRect(0, 0, 252, 280);
      x.fillStyle = '#4b525c'; x.textAlign = 'center'; x.font = '700 40px system-ui, sans-serif'; x.fillText('ESP32', 126, 130);
      x.font = '600 24px system-ui, sans-serif'; x.fillText('WROOM-32', 126, 172);
    });
    const sm = this.M.metal;
    const shield = this.mesh(new T.BoxGeometry(63, 9, 70), [sm, sm, this.mat('#ffffff', { map: shieldTop, metalness: 0.5, roughness: 0.35 }), sm, sm, sm], g, 55.5, Y1 + 3.2 + 4.5, 62);
    shield.material.forEach((m) => this.disp.includes(m) || this.disp.push(m));
    this.print(g, W, H, Y1 + 3.25, (x) => { // the antenna, on the module
      x.strokeStyle = '#c9a227'; x.lineWidth = 1.6; x.beginPath(); x.moveTo(27, 21);
      let px = 27; x.lineTo(px, 6); for (let i = 0; i < 3; i++) { x.lineTo(px += 8, 6); x.lineTo(px, 18); x.lineTo(px += 8, 18); x.lineTo(px, 6); } x.lineTo(px + 9, 6); x.stroke();
    });
    // USB-serial chip, regulator (SOT-223) with its tab, tantalum capacitor, a few small resistors and capacitors
    this.box(g, 45.5, 124, 20, 20, Y1, Y1 + 3.5, chipM);
    this.box(g, 24, 152, 26, 14, Y1, Y1 + 6.3, chipM); this.box(g, 31, 147, 12, 5, Y1, Y1 + 1.6, sm);
    for (const x of [28, 37, 46]) this.box(g, x - 1.5, 166, 3, 4, Y1, Y1 + 1.6, sm);
    this.box(g, 60, 153, 14, 8, Y1, Y1 + 6, this.mat('#d9a441', { roughness: 0.5 }));
    const smdR = this.mat('#2a2c31'), smdC = this.mat('#b08f63');
    for (const [x, z, t, m] of [[24, 106, 0, smdR], [24, 114, 0, smdC], [48, 106, 1, smdC], [58, 106, 1, smdR], [84, 108, 0, smdR], [84, 118, 0, smdC], [72, 128, 1, smdC], [72, 138, 1, smdR], [34, 130, 1, smdR], [34, 140, 1, smdC], [82, 152, 0, smdC], [82, 162, 0, smdR]]) this.box(g, x, z, t ? 3.2 : 6.3, t ? 6.3 : 3.2, Y1, Y1 + 2, m);
    // LEDs
    const pwr = this.box(g, 34, 108, 6, 4, Y1, Y1 + 2.4, this.mat('#3a1418', { emissive: '#ff3344', emissiveIntensity: 0 }));
    const io2 = this.box(g, 71, 108, 6, 4, Y1, Y1 + 2.4, this.mat('#14233d', { emissive: '#3d8bff', emissiveIntensity: 0 }));
    const gp = this.glow(g, 37, Y1 + 5, 110, 20, '#ff3344'), gi = this.glow(g, 74, Y1 + 5, 110, 26, '#3d8bff');
    // EN / BOOT buttons and the micro-USB socket, which overhangs the end of the board
    for (const x of [22, 77]) { this.box(g, x, 180, 12, 16, Y1, Y1 + 6.5, sm); this.cyl(g, x + 6, 188, 3.2, Y1 + 6.5, Y1 + 8.5, dark, 14); }
    this.box(g, 40.5, 186, 30, 22, Y1, Y1 + 10.5, sm);
    this.box(g, 43.5, 207.6, 24, 0.6, Y1 + 2.5, Y1 + 8, this.mat('#2b2f37'));
    // silkscreen: each pin's name beside it, on both faces
    const names = (x) => {
      x.fillStyle = '#c4cbd8'; x.font = '600 5px ui-monospace, Menlo, monospace'; x.textBaseline = 'middle';
      for (const p of d.pins) { const left = p.x < W / 2; x.textAlign = left ? 'left' : 'right'; x.fillText(p.label, left ? p.x + 5 : p.x - 5, p.y + 0.3); }
    };
    this.print(g, W, H, Y1 + 0.06, (x) => {
      names(x);
      x.fillStyle = '#7f8aa3'; x.textAlign = 'center'; x.font = '600 4.5px system-ui, sans-serif'; x.fillText('DEVKIT V1', 55.5, 173);
      x.font = '600 4px system-ui, sans-serif'; x.fillText('PWR', 37, 118); x.fillText('IO2', 74, 118); x.fillText('EN', 28, 200.5); x.fillText('BOOT', 83, 200.5);
    });
    this.print(g, W, H, Y0 - 0.06, (x) => {
      x.fillStyle = '#c4cbd8'; x.textAlign = 'center'; x.textBaseline = 'middle';
      x.font = '700 7px system-ui, sans-serif'; x.fillText('ESP32 DEVKIT V1', 55.5, 96);
      x.font = '600 4.5px system-ui, sans-serif'; x.fillText('CP2102 · AMS1117-3.3', 55.5, 106);
    }, true);
    this.live(c, (s) => {
      pwr.material.emissiveIntensity = s.power ? 1.6 : 0; gp.material.opacity = s.power ? 0.7 : 0;
      const l = s.led2 || 0; io2.material.emissiveIntensity = l * 2; gi.material.opacity = l * 0.9;
    });
  }

  build_led(g, c) {
    // A 5 mm LED standing on its two legs, over its pins: a Ø5.0 mm dome on a Ø5.8 mm flange, 8.6 mm tall, with the
    // lead frame (the anode's post, the cathode's anvil and cup) showing through the tinted epoxy.
    const T = THREE, X = 15, Z = 56, Y = LEGS.led;
    const m = this.mat('#ff3b3b', { transparent: true, opacity: 0.62, roughness: 0.12, metalness: 0, emissive: '#000000' });
    this.cyl(g, X, Z, 11.4, Y, Y + 4, m, 32);
    this.cyl(g, X, Z, 9.84, Y + 4, Y + 24.2, m, 32);
    this.mesh(new T.SphereGeometry(9.84, 32, 16, 0, Math.PI * 2, 0, Math.PI / 2), m, g, X, Y + 24.2, Z);
    this.box(g, 8.6, Z - 1, 2.8, 2, Y, Y + 15, this.M.lead); this.box(g, 16.5, Z - 1, 6.5, 2, Y, Y + 12, this.M.lead);
    this.box(g, 13, Z - 1.4, 9, 2.8, Y + 12, Y + 17, this.M.lead);
    const glow = this.glow(g, X, Y + 20, Z, 60, '#ff3b3b');
    let last = '';
    this.live(c, (s) => {
      const col = s.burnt ? '#3b2f2a' : (LED_COLORS[c.props.color] || LED_COLORS.red); const b = s.b || 0;
      if (col !== last) { m.color.set(col); m.emissive.set(col); glow.material.color.set(col); last = col; }
      m.emissiveIntensity = b * 1.6; m.opacity = s.burnt ? 0.95 : 0.6 + 0.35 * b;
      glow.material.opacity = b > 0.02 ? 0.25 + 0.6 * b : 0; glow.scale.setScalar(44 + 30 * b);
    });
  }

  build_resistor(g, c) {
    // a 1/4 W resistor: a 6.8 × 2.5 mm body that swells over its two end caps, on legs bent down 10.16 mm apart
    const T = THREE, Y = LEGS.resistor, turn = (m) => { m.rotation.z = Math.PI / 2; return m; };
    this.rod(g, [15, Y, 8], [55, Y, 8], 0.9, this.M.lead);
    for (const x of [15, 55]) this.mesh(new T.SphereGeometry(0.9, 8, 6), this.M.lead, g, x, Y, 8, false);
    const bm = this.mat('#d8c39a', { roughness: 0.45 });
    turn(this.mesh(new T.CylinderGeometry(4.5, 4.5, 20, 24), bm, g, 35, Y, 8));
    for (const x of [25.5, 44.5]) this.mesh(new T.SphereGeometry(5.3, 20, 14), bm, g, x, Y, 8).scale.set(0.85, 1, 1);
    // three value bands (the first sits on the end cap) and the tolerance band on the other cap
    const bands = [[25.5, 5.38, 2.4], [30.6, 4.58, 2.2], [34.8, 4.58, 2.2], [44.5, 5.38, 2.4]].map(([x, r, w]) => turn(this.mesh(new T.CylinderGeometry(r, r, w, 24), this.mat('#000', { roughness: 0.5 }), g, x, Y, 8, false)));
    let last = '';
    this.live(c, () => {
      const k = String(c.props.ohms); if (k === last) return; last = k;
      const cols = ['#111', '#8b4513', '#e53935', '#fb8c00', '#fdd835', '#43a047', '#1e88e5', '#8e24aa', '#9e9e9e', '#fafafa'];
      const s = String(Math.max(1, Math.round(+c.props.ohms || 220)));
      const bc = s.length < 2 ? [cols[0], cols[+s], cols[0], '#c9a227'] : [cols[+s[0]], cols[+s[1]], cols[Math.min(9, s.length - 2)], '#c9a227'];
      bands.forEach((b, i) => b.material.color.set(bc[i]));
    });
  }

  build_button(g, c) {
    // a 6 × 6 mm tactile switch, 4.3 mm tall: a black base, a pressed-steel cover with four studs, a round actuator
    // carrying a coloured cap
    const base = this.mat('#22252b', { roughness: 0.6 });
    this.box(g, 1, 7, 24, 24, 0, 13.5, base);
    this.box(g, 1.6, 7.6, 22.8, 22.8, 13.5, 14.6, this.M.metal);
    for (const [x, z] of [[4.6, 10.6], [21.4, 10.6], [4.6, 27.4], [21.4, 27.4]]) this.cyl(g, x, z, 1.5, 14.6, 15.1, base, 10);
    this.cyl(g, 13, 19, 4.5, 14.6, 17, this.mat('#1a1c21'), 20);
    const capM = this.mat('#e5484d', { roughness: 0.35 });
    const cap = this.cyl(g, 13, 19, 7.2, 17, 21, capM, 28);
    let last = '';
    this.live(c, (s) => {
      const col = BTN_COLORS[c.props.color] || BTN_COLORS.red;
      if (col !== last) { capM.color.set(col); last = col; }
      cap.position.y = 19 + (s.pressed ? -1.4 : 0);
    });
  }

  build_pot(g, c) {
    // a 9 mm × 9 mm body, 6 mm tall; the Ø6 mm shaft rises 13 mm above the board
    // round body with a bushing, as in the reference photos: a Ø9 mm body, the knob on a Ø6 mm shaft
    this.cyl(g, 28, 21.5, 17.5, 0, 24, this.mat('#b9975a', { metalness: 0.6, roughness: 0.4 }), 40);
    this.cyl(g, 28, 21.5, 7, 24, 26, this.mat('#9aa1ab', { metalness: 0.7, roughness: 0.3 }), 24);
    this.cyl(g, 28, 21.5, 11.8, 24, 75, this.mat('#d7dbe2', { metalness: 0.4, roughness: 0.4 }), 32);
    const knob = new THREE.Group(); knob.position.set(28, 75, 21.5); g.add(knob);
    this.box(knob, -1.2, -11.8, 2.4, 8, 0, 1.5, this.mat('#2a2e36'));
    this.cyl(knob, 0, 0, 14, 0, 12, this.mat('#15171c', { roughness: 0.5 }), 32); // the black knob, as in the photos
    this.live(c, () => { knob.rotation.y = -(-135 + 270 * (+c.props.value)) * DEG; });
  }

  build_breadboard(g, c, d) {
    // A half-size breadboard: an 8.5 mm white block with square holes on the 2.54 mm grid, a groove 1.5 mm deep
    // between rows e and f, and a red and a blue line beside each pair of rails.
    const T = THREE, w = d.w, h = d.h, H = BREADBOARD_H, G = 6;
    const y = (id) => d.pins.find((p) => p.id === id).y, g0 = y('1e') + 6, g1 = y('1f') - 6;
    const white = this.mat('#f2f0e9', { roughness: 0.5 });
    this.box(g, 0, 0, w, h, 0, H - G, white);
    this.box(g, 0, 0, w, g0, H - G, H, white); this.box(g, 0, g1, w, h - g1, H - G, H, white);
    const red = this.mat('#e5484d'), blue = this.mat('#3d8bff');
    for (const [at, m] of [[y('T+1') - 6, red], [y('T-1') + 6, blue], [y('B+1') - 6, red], [y('B-1') + 6, blue]]) this.box(g, 8, at - 0.8, w - 16, 1.6, H, H + 0.2, m);
    // the holes: a dark square mouth, a little below the top face
    const geo = new T.BoxGeometry(4.1, 0.5, 4.1); this.disp.push(geo);
    const holes = new T.InstancedMesh(geo, this.mat('#1b1c21', { roughness: 0.9 }), d.pins.length), m4 = new T.Matrix4();
    d.pins.forEach((p, i) => { m4.makeTranslation(p.x, H - 0.15, p.y); holes.setMatrixAt(i, m4); });
    holes.instanceMatrix.needsUpdate = true; holes.receiveShadow = true; g.add(holes);
    // printed on the top, as on the real board: the row letters a–j at both ends, the column numbers along
    // the outer rows, and + / − at the ends of the rails
    const S = 6, pin = (id) => d.pins.find((p) => p.id === id), last = d.pins.filter((p) => /^\d+a$/.test(p.id)).length;
    const print = this.tex(w * S, h * S, (x) => {
      x.scale(S, S); x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillStyle = '#7a808c';
      x.font = '600 5.5px system-ui, sans-serif';
      for (const r of 'abcdefghij') for (const at of [6, w - 6]) x.fillText(r, at, pin('1' + r).y);
      for (let col = 1; col <= last; col += (col === 1 ? 4 : 5)) for (const at of [pin('1a').y - 7.5, pin('1j').y + 7.5]) x.fillText(String(col), pin(col + 'a').x, at);
      x.font = '700 8px system-ui, sans-serif';
      for (const [id, sign, color] of [['T+1', '+', '#e5484d'], ['T-1', '−', '#3d8bff'], ['B+1', '+', '#e5484d'], ['B-1', '−', '#3d8bff']]) {
        x.fillStyle = color; for (const at of [14, w - 6]) x.fillText(sign, at, pin(id).y);
      }
    });
    const pl = this.mesh(new T.PlaneGeometry(w, h), this.mat('#ffffff', { map: print, transparent: true, roughness: 0.8 }), g, w / 2, H + 0.12, h / 2, false);
    pl.rotation.x = -Math.PI / 2; pl.raycast = () => {};
  }

  build_hcsr04(g, c, d) {
    // a blue 45 × 20 mm board, 1.6 mm thick, and two 16 mm × 12 mm metal transducers with mesh tops
    this.box(g, 0, 0, d.w, d.h, 0, 6, this.mat('#1d5fb5', { roughness: 0.5 }));
    const mesh = this.mat('#2c2f35');
    // transducer centres at 6.8 mm and 35.1 mm from the left edge (from the reference photos); they overhang the board a little
    for (const x of [27, 138]) { this.cyl(g, x, 39.5, 31.5, 6, 53, this.M.metal, 40); this.cyl(g, x, 39.5, 26, 53, 53.8, mesh, 40); }
    // the 4 MHz crystal between the transducers, and the four corner holes
    this.box(g, 66, 4, 44, 20, 6, 14, this.mat('#c9a227', { metalness: 0.6, roughness: 0.3 }));
    for (const [x, z] of [[4, 4], [173, 4], [4, 75], [173, 75]]) this.cyl(g, x, z, 3, 5.9, 6.1, this.mat('#0d1f4a'), 12);
  }

  build_ds18b20(g, c) {
    // a TO-92 package standing over its three legs, with the 18B20 mark on the flat face
    const T = THREE, Z = 62, Y = LEGS.ds18b20, bm = this.mat('#222', { roughness: 0.5 });
    this.mesh(new T.CylinderGeometry(9.75, 9.75, 19, 28, 1, false, Math.PI / 2, Math.PI), bm, g, 15, Y + 9.5, Z);
    const face = this.tex(156, 152, (x) => { x.fillStyle = '#222'; x.fillRect(0, 0, 156, 152); x.fillStyle = '#ddd'; x.textAlign = 'center'; x.font = '600 28px system-ui, sans-serif'; x.fillText('DALLAS', 78, 60); x.fillText('18B20', 78, 96); });
    this.mesh(new T.PlaneGeometry(19.5, 19), this.mat('#ffffff', { map: face, roughness: 0.5 }), g, 15, Y + 9.5, Z + 0.05, false);
  }

  build_oled(g, c, d) {
    // a 27.3 × 27.8 mm blue board, a glass panel, and the lit pixels on a 21.74 × 10.86 mm active area
    const T = THREE, aw = 85.6, ah = 42.8, ax = 11.2, ay = 28.6;
    this.box(g, 0, 0, d.w, d.h, 0, 6, this.mat('#1d3f8f', { roughness: 0.5 }));
    this.box(g, 4, 22, 100, 56, 6, 8, this.mat('#05070b', { roughness: 0.3 }));
    for (const [x, z] of [[4, 4], [104, 4], [4, 105], [104, 105]]) this.cyl(g, x, z, 3.5, 5.9, 6.1, this.mat('#0d1f4a'), 12); // the four mounting holes
    const tex = this.tex(128, 64, (x) => { x.fillStyle = '#05070b'; x.fillRect(0, 0, 128, 64); });
    const screen = this.mesh(new T.PlaneGeometry(aw, ah), this.mat('#ffffff', { map: tex, emissive: '#9fd8ff', emissiveIntensity: 0.25 }), g, ax + aw / 2, 8.1, ay + ah / 2, false);
    screen.rotation.x = -Math.PI / 2;
    let last = '';
    this.live(c, (s) => {
      const dd = s.d; if (!dd) return;
      const sig = dd.on ? dd.buf.join(',') + dd.invert : 'off'; if (sig === last) return; last = sig;
      const x = tex.image.getContext('2d');
      x.fillStyle = '#05070b'; x.fillRect(0, 0, 128, 64);
      if (!dd.on) return;
      const lit = (px, py) => !!(dd.buf[px + (py >> 3) * dd.w] & (1 << (py & 7))) !== dd.invert;
      x.fillStyle = '#e6f2ff';
      for (let py = 0; py < 64; py++) for (let px = 0; px < 128; px++) if (lit(px, py)) x.fillRect(px, py, 1, 1);
      tex.needsUpdate = true;
    });
  }

  // ---------- real-size modules (dimensions in diagram units: 1 unit = 0.254 mm) ----------
  build_lcd_parallel(g, c, d) {
    // HD44780 16×2 as in the reference photos: a green board with a 16-pin header, a black frame, and a grey-green screen with its character cells
    this.box(g, 0, 0, d.w, d.h, 0, 6, this.mat('#1f7a3a', { roughness: 0.5 }));
    this.box(g, 22, 22, 271, 98, 6, 11, this.mat('#1a1a1a', { roughness: 0.6 }));
    this.box(g, 30, 30, 255, 82, 11, 12.2, this.mat('#2a2a2a', { roughness: 0.3 }));
    const screen = this.tex(256, 64, (x) => {
      x.fillStyle = '#9fb89a'; x.fillRect(0, 0, 256, 64);
      x.fillStyle = '#2f3f2f';
      for (let r = 0; r < 2; r++) for (let k = 0; k < 16; k++) x.fillRect(8 + k * 15.5, 6 + r * 30, 12, 24);
    });
    this.mesh(new THREE.PlaneGeometry(255, 82), this.mat('#ffffff', { map: screen }), g, 157.5, 12.4, 71).rotation.x = -Math.PI / 2;
  }

  build_mpu6050(g, c, d) {
    // GY-521: a 21 × 16 mm blue board with the 4 × 4 mm MPU-6050 chip
    this.box(g, 0, 0, d.w, d.h, 0, 6, this.mat('#2a6fb8', { roughness: 0.5 }));
    this.box(g, 36, 25, 16, 16, 6, 8, this.mat('#15171c'));
    this.box(g, 22, 12, 6, 4, 6, 9, this.M.gold);
    this.box(g, 60, 46, 5, 5, 6, 8, this.mat('#222'));
    for (const z of [12, 52]) this.cyl(g, 76, z, 6, 5.9, 6.1, this.mat('#0d1f4a'), 16); // the two mounting holes on the right edge
  }

  build_bme280(g, c, d) {
    // a BME280 breakout: a 16 × 18 mm blue board with the 2.5 × 2.5 mm sensor under its metal lid
    // a black breakout board with two mounting holes at the top and a Qwiic connector on the left, as in the reference photos
    this.box(g, 0, 0, d.w, d.h, 0, 6, this.mat('#15171c', { roughness: 0.5 }));
    for (const x of [8, 56]) this.cyl(g, x, 8, 5, 5.9, 6.1, this.mat('#050505'), 12);
    this.box(g, 0, 24, 8, 22, 6, 10, this.mat('#2a2c33', { roughness: 0.6 }));
    this.box(g, 27, 30, 10, 10, 6, 8, this.mat('#c4c8cf', { metalness: 0.6, roughness: 0.35 }));
    this.box(g, 14, 50, 8, 3, 6, 7, this.mat('#222'));
  }

  build_ws2812_strip(g, c, d) {
    // 8 × 5050 WS2812B on a black strip: each LED is a 5 × 5 mm package whose lens shows its colour
    this.box(g, 0, 0, d.w, d.h, 0, 4, this.mat('#111319', { roughness: 0.6 }));
    const lens = [];
    for (let i = 0; i < 8; i++) {
      const x = 18.5 + i * 25;
      this.box(g, x - 10, 10, 20, 20, 4, 8, this.mat('#f7f7f2', { roughness: 0.4 }));
      const m = this.mat('#000', { emissive: '#000', emissiveIntensity: 0 }); lens.push(m);
      this.box(g, x - 6, 14, 12, 12, 8, 9, m);
    }
    this.live(c, (s) => (s.rgb || []).forEach((v, i) => { const m = lens[i]; if (!m) return; m.color.setHex(v || 0); m.emissive.setHex(v || 0); m.emissiveIntensity = ((v >> 16) | (v >> 8) | v) & 255 ? 1.2 : 0; }));
  }

  build_ws2812_ring(g, c, d) {
    // 16 × 5050 WS2812B on a 44.5 mm ring with a white diffuser in the middle
    this.mesh(new THREE.RingGeometry(62, 88, 64), this.mat('#1b1d22', { roughness: 0.5 }), g, 88, 4, 88, false).rotation.x = -Math.PI / 2;
    const lens = [];
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2 - Math.PI / 2, x = 88 + Math.cos(a) * 75, z = 88 + Math.sin(a) * 75;
      this.box(g, x - 10, z - 10, 20, 20, 4, 8, this.mat('#f7f7f2', { roughness: 0.4 }));
      const m = this.mat('#000', { emissive: '#000', emissiveIntensity: 0 }); lens.push(m);
      this.box(g, x - 6, z - 6, 12, 12, 8, 9, m);
    }
    this.live(c, (s) => (s.rgb || []).forEach((v, i) => { const m = lens[i]; if (!m) return; m.color.setHex(v || 0); m.emissive.setHex(v || 0); m.emissiveIntensity = ((v >> 16) | (v >> 8) | v) & 255 ? 1.2 : 0; }));
  }

  build_tm1637(g, c, d) {
    // a red 42 × 24 mm module with four 0.36" digits behind a dark window
    // a blue 42 × 24 mm board with four corner holes, four 0.36" digits and a colon, as in the reference photos
    this.box(g, 0, 0, d.w, d.h, 0, 4, this.mat('#1d5fb5', { roughness: 0.5 }));
    for (const [x, z] of [[6, 6], [159, 6], [6, 88], [159, 88]]) this.cyl(g, x, z, 3, 3.9, 4.1, this.mat('#0d1f4a'), 12);
    this.box(g, 12, 16, 141, 62, 4, 5, this.mat('#1b0d0e', { roughness: 0.4 }));
    for (let i = 0; i < 4; i++) this.box(g, 22 + i * 34, 26, 24, 36, 5, 6, this.mat('#2a0f11'));
    for (const z of [36, 50]) this.box(g, 82, z, 4, 4, 5, 6, this.mat('#7a1218'));
  }

  build_ds3231(g, c, d) {
    // ZS-042 board: a 38 × 22 mm blue board, the DS3231 and AT24C32 chips, and the coin-cell holder (Ø20 mm)
    this.box(g, 0, 0, d.w, d.h, 0, 6, this.mat('#1d4ea8', { roughness: 0.5 }));
    this.box(g, 40, 30, 30, 40, 6, 9, this.mat('#15171c'));
    this.box(g, 80, 30, 14, 20, 6, 8, this.mat('#15171c'));
    this.cyl(g, 116, 44, 20, 6, 8, this.mat('#9aa1ab', { metalness: 0.7, roughness: 0.3 }), 32);
    this.cyl(g, 116, 44, 18, 8, 11, this.mat('#c8ccd2', { metalness: 0.5, roughness: 0.3 }), 32);
  }

  build_keypad(g, c, d) {
    // a 4 × 4 membrane keypad, 69 × 76 mm, with its key labels printed on the membrane
    // a membrane keypad as in the reference photos: a dark frame with blue keys and red legends
    this.box(g, 0, 0, d.w, d.h, 0, 3, this.mat('#1b1d22', { roughness: 0.7 }));
    const face = this.tex(272, 300, (x) => {
      x.fillStyle = '#1b1d22'; x.fillRect(0, 0, 272, 300);
      const L = [['1', '2', '3', 'A'], ['4', '5', '6', 'B'], ['7', '8', '9', 'C'], ['*', '0', '#', 'D']];
      for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) {
        const cx = 23.5 + 75 * k, cy = 37.5 + 75 * r;
        x.fillStyle = '#4f9fd6'; x.beginPath(); x.roundRect(cx - 27, cy - 27, 54, 54, 6); x.fill();
        x.fillStyle = '#d32f2f'; x.textAlign = 'center'; x.textBaseline = 'middle'; x.font = '600 34px system-ui, sans-serif'; x.fillText(L[r][k], cx, cy + 2);
      }
    });
    this.mesh(new THREE.PlaneGeometry(272, 300), this.mat('#ffffff', { map: face }), g, 136, 3.2, 150, false).rotation.x = -Math.PI / 2;
  }

  build_ir_receiver(g, c, d) {
    // a VS1838B on a small black board: a 6.4 × 7.6 mm receiver with its lens on top
    this.box(g, 4, 4, 32, 48, 0, 2, this.mat('#222'));
    this.box(g, 8, 8, 24, 30, 2, 12, this.mat('#2b2e36', { roughness: 0.3 }));
    this.cyl(g, 20, 20, 6, 12, 13.5, this.mat('#3a3f4a', { roughness: 0.2 }), 20);
  }

  build_ir_remote(g, c, d) {
    // a 21-key NEC remote: a 21 × 51 mm body with a row of keys and the IR emitter at the top
    // a 21-key NEC remote as in the reference photos: a dark body with white round keys and an orange power key
    this.box(g, 0, 0, d.w, d.h, 0, 8, this.mat('#1d1f24', { roughness: 0.5 }));
    const key = this.mat('#e8e9ec', { roughness: 0.4 });
    for (let r = 0; r < 7; r++) for (let k = 0; k < 3; k++) this.cyl(g, 18 + k * 24, 20 + r * 24, 7, 8, 9.5, r === 0 && k === 0 ? this.mat('#f07a2a') : key, 14);
    this.cyl(g, 42, 180, 4, 8, 9, this.mat('#050505', { roughness: 0.2 }), 12);
  }

  build_stepper(g, c, d) {
    // a 28BYJ-48 motor (Ø28 × 19 mm, Ø5 mm shaft) beside its ULN2003 driver board (35 × 25 mm)
    // the motor as in the reference photos: a silver can with a blue plastic cap, two mounting ears and the shaft
    this.cyl(g, 55, 55, 55, 0, 75, this.mat('#c9ccd2', { metalness: 0.4, roughness: 0.5 }), 48);
    this.cyl(g, 55, 55, 56, 0, 10, this.mat('#2f6fd0', { roughness: 0.5 }), 48);
    for (const z of [18, 92]) this.box(g, 46, z - 4, 18, 8, 0, 4, this.mat('#c9ccd2', { metalness: 0.4 }));
    this.cyl(g, 55, 55, 50, 75, 76, this.mat('#9aa0a8', { metalness: 0.4 }), 40);
    this.cyl(g, 55, 55, 10, 76, 111, this.M.metal, 20);
    // the ULN2003 driver: a beige board with a white five-pin connector, the chip and mounting holes
    this.box(g, 118, 6, 138, 98, 0, 6, this.mat('#c9b98a', { roughness: 0.6 }));
    for (const [x, z] of [[124, 12], [250, 12], [124, 98], [250, 98]]) this.cyl(g, x, z, 4, 5.9, 6.1, this.mat('#4a4438'), 12);
    this.box(g, 130, 16, 30, 14, 6, 12, this.mat('#f2f2f2', { roughness: 0.5 }));
    this.box(g, 150, 30, 40, 20, 6, 10, this.mat('#15171c'));
  }

  build_rgb_led(g, c, d) {
    // a 5 mm RGB LED standing over its four legs: a frosted Ø5 mm dome whose colour follows the three channels
    const T = THREE, X = 22, Z = d.pins[0].y, Y = LEGS.rgb_led;
    const m = this.mat('#f5f5f5', { transparent: true, opacity: 0.8, roughness: 0.3 });
    this.cyl(g, X, Z, 11.4, Y, Y + 4, m, 32);
    this.cyl(g, X, Z, 9.84, Y + 4, Y + 24.2, m, 32);
    this.mesh(new T.SphereGeometry(9.84, 32, 16, 0, Math.PI * 2, 0, Math.PI / 2), m, g, X, Y + 24.2, Z);
    this.box(g, X - 6, Z - 1.2, 12, 2.4, Y, Y + 14, this.M.lead);
    this.live(c, (s) => { const r = (s.r || 0), gg = (s.g || 0), b = (s.b || 0); m.color.setRGB(0.25 + 0.75 * r, 0.25 + 0.75 * gg, 0.25 + 0.75 * b); m.emissive.setRGB(r, gg, b); m.emissiveIntensity = 1.4; });
  }

  build_seg7(g, c, d) {
    // a 0.56" digit: a black block with a window and seven lit segments (the segments show when they are on)
    this.box(g, 0, 0, d.w, d.h, 0, 10, this.mat('#111319', { roughness: 0.5 }));
    this.box(g, 6, 12, 48, 72, 10, 10.5, this.mat('#1a1d24'));
    const SEG = { a: [12, 12, 36, 6], b: [44, 16, 6, 30], c: [44, 50, 6, 30], d: [12, 78, 36, 6], e: [6, 50, 6, 30], f: [6, 16, 6, 30], g: [12, 45, 36, 6] };
    const mats = {};
    for (const [k, [x, z, w, dd]] of Object.entries(SEG)) { mats[k] = this.mat('#3a0d12', { emissive: '#ff3344', emissiveIntensity: 0 }); this.box(g, x, z, w, dd, 10.5, 11.5, mats[k]); }
    this.live(c, (s) => { const on = (s.on) || {}; for (const k of Object.keys(mats)) mats[k].emissiveIntensity = (on[k] || 0) * 2; });
  }

  build_slide_switch(g, c, d) {
    // an SPDT slide switch over its three legs: a pressed-steel case with a black slider that moves to the ON side
    const Z = d.pins[0].y, Y = LEGS.slide_switch;
    this.box(g, 4, Z - 15, 48, 30, Y, Y + 14, this.mat('#c3c8d0', { metalness: 0.7, roughness: 0.35 }));
    this.box(g, 12, Z - 7, 32, 14, Y + 14, Y + 14.4, this.mat('#15171c'));
    const knob = this.box(g, 14, Z - 5, 12, 10, Y + 14, Y + 26, this.mat('#1b1d22', { roughness: 0.5 }));
    this.live(c, () => { knob.position.x = 20 + (c.props.on ? 16 : 0); });
  }

  build_battery(g, c, d) {
    // a 9 V block, 48.5 × 26.5 × 17.5 mm, with two snap terminals on top
    this.box(g, 0, 0, d.w, d.h, 0, 69, this.mat('#2b2f37', { roughness: 0.6 }));
    const label = this.tex(192, 104, (x) => { x.fillStyle = '#2b2f37'; x.fillRect(0, 0, 192, 104); x.fillStyle = '#e5e7eb'; x.font = '700 40px system-ui, sans-serif'; x.textAlign = 'center'; x.fillText('9V', 96, 62); });
    this.mesh(new THREE.PlaneGeometry(192, 104), this.mat('#ffffff', { map: label }), g, 96, 69.1, 52, false).rotation.x = -Math.PI / 2;
    this.cyl(g, 30, 52, 10, 69, 72, this.M.metal, 20);
    this.cyl(g, 162, 52, 10, 69, 72, this.M.metal, 20);
  }

  build_fsr(g, c, d) {
    // an FSR 402: an 18.5 mm round sensing disc with a short tail and two pins
    this.cyl(g, 37, 40, 36, 0, 2, this.mat('#2a2d33', { roughness: 0.6 }), 48);
    this.cyl(g, 37, 40, 29, 2, 2.6, this.mat('#4a505a', { roughness: 0.5 }), 48);
    this.box(g, 31, 74, 12, 26, 0, 2, this.mat('#2a2d33'));
    for (const x of [32, 42]) this.box(g, x - 2, 96, 4, 4, 2, 2.6, this.M.metal);
  }

  build_vibmotor(g, c, d) {
    // a 10 mm coin vibration motor: a Ø10 × 3.4 mm metal can with its two leads
    this.cyl(g, 22, 26, 20, 0, 14, this.M.metal, 40);
    this.cyl(g, 22, 26, 14, 14, 14.6, this.mat('#222'), 32);
    for (const x of [17, 27]) this.leg(g, x, 26, x, 60);
  }

  build_tp4056(g, c, d) {
    // a TP4056 charger: a 26 × 17 mm board with the charge IC, the USB socket, two LEDs and the inductor
    this.box(g, 0, 0, d.w, d.h, 0, 6, this.mat('#2d7f96', { roughness: 0.5 }));
    this.box(g, 40, 25, 19, 15, 6, 8, this.mat('#15171c'));
    this.box(g, 0, 26, 8, 14, 6, 9, this.M.metal);
    this.box(g, 70, 10, 4, 4, 6, 7, this.mat('#ff3b3b', { emissive: '#ff3b3b', emissiveIntensity: 0.3 }));
    this.box(g, 78, 10, 4, 4, 6, 7, this.mat('#22c55e', { emissive: '#22c55e', emissiveIntensity: 0.3 }));
    this.cyl(g, 60, 52, 4, 6, 10, this.mat('#222'), 12);
  }

  build_buckboost(g, c, d) {
    // a 3.3 V buck-boost regulator: a 19 × 12 mm board with the inductor, the IC and two capacitors
    this.box(g, 0, 0, d.w, d.h, 0, 6, this.mat('#1a3d7c', { roughness: 0.5 }));
    this.cyl(g, 30, 23, 9, 6, 12, this.mat('#2d3139'), 24);
    this.box(g, 46, 14, 14, 18, 6, 8, this.mat('#15171c'));
    for (const x of [10, 20]) this.cyl(g, x, 23, 4, 6, 11, this.M.gold, 12);
  }

  build_joystick(g, c, d) {
    // a KY-023 joystick: a 26 × 34 mm blue board with the thumb stick under a red cap
    this.box(g, 0, 0, d.w, d.h, 0, 6, this.mat('#1d4ea8', { roughness: 0.5 }));
    this.box(g, 30, 40, 42, 42, 6, 12, this.mat('#2a2e36'));
    this.cyl(g, 51, 61, 11, 12, 30, this.mat('#111', { roughness: 0.4 }), 24);
    this.cyl(g, 51, 61, 14, 28, 34, this.mat('#e5484d', { roughness: 0.4 }), 24);
  }

  build_encoder(g, c, d) {
    // a KY-040 rotary encoder: an 18 × 31 mm blue board, the encoder body, a Ø6 mm shaft and a Ø15 mm knob
    this.box(g, 0, 0, d.w, d.h, 0, 6, this.mat('#1d4ea8', { roughness: 0.5 }));
    this.box(g, 20, 20, 32, 32, 6, 14, this.mat('#8a8f98', { roughness: 0.4 }));
    this.cyl(g, 36, 36, 11, 14, 20, this.M.metal, 24);
    this.cyl(g, 36, 36, 29, 20, 40, this.mat('#15171c', { roughness: 0.5 }), 40);
  }

  build_l298n(g, c, d) {
    // an L298N module: a 43 × 43 mm red board, the black heatsink with its fins, two blue screw terminals and the capacitors
    this.box(g, 0, 0, d.w, d.h, 0, 6, this.mat('#c62828', { roughness: 0.5 }));
    this.box(g, 42, 40, 84, 60, 6, 22, this.mat('#1b1d22', { roughness: 0.4 }));
    for (let i = 0; i < 8; i++) this.box(g, 44 + i * 10, 42, 4, 56, 22, 36, this.mat('#222', { roughness: 0.4 }));
    this.box(g, 0, 40, 22, 26, 6, 18, this.mat('#1d4ea8'));
    this.box(g, 147, 40, 22, 26, 6, 18, this.mat('#1d4ea8'));
    this.cyl(g, 120, 20, 8, 6, 20, this.mat('#2a2d33'), 16);
  }

  build_sensor_module(g, c, d) {
    // An LM393 sensor board from above: the sensor at one end, the blue threshold trimmer, the comparator chip, a
    // mounting hole, two LEDs, and a right-angle header whose pins point out of the other end.
    const T = THREE, { x0, y0, W, H, color, bare, head } = d.module, r = x0 + W, cy = y0 + H / 2, top = PCB_T;
    const dark = this.mat('#15171c', { roughness: 0.5 }), metal = this.mat('#c9ced6', { metalness: 0.55, roughness: 0.35 });
    this.pcb(g, [[x0, y0], [r, y0], [r, y0 + H], [x0, y0 + H]], bare ? [] : [[r - 34, cy, 5.9]], 0, top, this.mat(color, { roughness: 0.5 }));
    for (const p of d.pins) { this.box(g, r - 10, p.y - 5, 10, 10, top, top + 10, this.M.header); this.box(g, r - 2, p.y - 1.25, d.w - r + 2, 2.5, top + 2.5, top + 5, this.M.gold); }
    const fired = this.mat('#4a1515', { emissive: '#ff3030', emissiveIntensity: 0 });
    this.box(g, r - 23, y0 + H - 7.5, 6, 3.5, top, top + 2.4, fired);
    this.live(c, (s) => { fired.emissiveIntensity = s.fired ? 1.8 : 0; });
    if (!bare) {
      this.box(g, r - 94, cy - 14, 26, 28, top, top + 19, this.mat('#2463c9', { roughness: 0.4 })); // 3362-style trimmer, 4.9 mm tall
      this.cyl(g, r - 81, cy, 7, top + 19, top + 20, this.mat('#e8dfc8', { metalness: 0.3, roughness: 0.5 }), 16);
      this.box(g, r - 86, cy - 0.7, 10, 1.4, top + 20, top + 20.3, this.mat('#6b6250'));
      this.box(g, r - 63, cy - 7.5, 19, 15, top + 0.6, top + 6.5, dark); // LM393, SO-8
      for (let i = 0; i < 4; i++) for (const z of [cy - 11, cy + 7.5]) this.box(g, r - 61.5 + i * 5, z, 2, 3.5, top, top + 1.6, this.M.lead);
      this.box(g, r - 23, y0 + 4, 6, 3.5, top, top + 2.4, this.mat('#1c5a30', { emissive: '#3ddc6f', emissiveIntensity: 0.9 }));
      for (const [x, z] of [[r - 106, cy - 12], [r - 106, cy + 9], [r - 42, y0 + 5], [r - 42, y0 + H - 8]]) this.box(g, x, z, 6.3, 3.2, top, top + 2, this.mat('#2a2c31'));
    }
    if (head === 'mic') { // electret capsule, Ø9.7 × 6.7 mm
      this.cyl(g, x0 + 22, cy, 19, top, top + 26, metal, 28); this.cyl(g, x0 + 22, cy, 14, top + 26, top + 26.3, dark, 24);
    } else if (head === 'ir') { // a 5 mm diode lying flat, its dome pointing away from the board
      const body = this.mat('#2a2630', { roughness: 0.25 });
      const b = this.mesh(new T.CylinderGeometry(10, 10, 24, 20), body, g, x0 - 14, top + 8, cy); b.rotation.z = Math.PI / 2;
      this.mesh(new T.SphereGeometry(10, 20, 12), body, g, x0 - 26, top + 8, cy);
      for (const z of [cy - 5, cy + 5]) this.rod(g, [x0 - 2, top + 8, z], [x0 + 8, top + 1, z], 0.9, this.M.lead);
    } else if (head === 'ldr') { // a 5 mm photoresistor on its two legs
      for (const z of [cy - 5, cy + 5]) this.cyl(g, x0 + 12, z, 0.9, top, top + 14, this.M.lead, 8);
      this.cyl(g, x0 + 12, cy, 10, top + 14, top + 22, this.mat('#e9a25a', { roughness: 0.6 }), 24);
      this.cyl(g, x0 + 12, cy, 8, top + 22, top + 22.3, this.mat('#8c2f1b'), 20);
    } else if (head === 'tcrt') { // TCRT5000: 10.2 × 5.8 × 7 mm, the LED and the phototransistor under two small domes
      this.box(g, x0 + 4, cy - 20, 23, 40, top, top + 24, dark);
      this.cyl(g, x0 + 15.5, cy - 9.5, 6, top + 24, top + 28, this.mat('#9cc7f2', { roughness: 0.2, transparent: true, opacity: 0.85 }), 16);
      this.cyl(g, x0 + 15.5, cy + 9.5, 6, top + 24, top + 28, this.mat('#0a0a0c', { roughness: 0.2 }), 16);
    } else if (head === 'can') { // MQ gas sensor: bakelite base, steel can, mesh window
      this.cyl(g, x0 + 46, cy, 37, top, top + 8, dark, 36); this.cyl(g, x0 + 46, cy, 33, top + 8, top + 67, metal, 36);
      this.cyl(g, x0 + 46, cy, 19, top + 67, top + 67.4, this.mat('#6f7782', { metalness: 0.4, roughness: 0.7 }), 24);
    } else if (head === 'fork' || head === 'plate') { // the sensor is its own board, joined to this one by two wires
      const fork = head === 'fork', px = x0 - (fork ? 250 : 227), t = cy - (fork ? 39.5 : 78.5), green = this.mat('#1f6f3a', { roughness: 0.6 });
      const nickel = this.mat('#c9cdd3', { metalness: 0.6, roughness: 0.35 });
      if (fork) {
        for (const o of [0, 51]) this.pcb(g, [[px + 2, t + 14 + o], [px + 14, t + 2 + o], [px + 180, t + 2 + o], [px + 180, t + 26 + o], [px + 14, t + 26 + o]], [], 0, top, nickel);
        this.box(g, px + 177, t, 59, 79, 0, top, green);
      } else {
        this.box(g, px, t, 213, 157, 0, top, green);
        for (let i = 0; i < 12; i++) this.box(g, i % 2 ? px + 22 : px + 10, t + 11.5 + i * 11.7, 164, 5, top, top + 0.3, nickel);
        for (const x of [px + 7.5, px + 183.5]) this.box(g, x, t + 11.5, 5, 134, top, top + 0.3, nickel);
      }
      const hx = px + (fork ? 222 : 199);
      this.box(g, hx, cy - 10, 10, 20, top, top + 10, this.M.header); this.box(g, x0, cy - 10, 10, 20, top, top + 10, this.M.header);
      for (const [z, col] of [[cy - 5, '#d94a4a'], [cy + 5, '#2b2f37']]) this.rod(g, [hx + 5, top + 11, z], [x0 + 5, top + 11, z], 1.4, this.mat(col, { roughness: 0.7 }));
    }
  }

  build_esp32c3(g, c, d) {
    // an ESP32-C3 Super Mini: an 18 × 22.5 mm black board, the USB-C socket at the top, BOOT and RST below it,
    // the bare chip turned 45°, the red chip antenna at the bottom, and the pin names printed beside the pins
    const T = THREE, top = 4;
    this.box(g, 0, 0, d.w, d.h, 0, top, this.mat('#1a1d24', { roughness: 0.6 }));
    this.box(g, 21, -4, 29, 28, top, top + 12.6, this.M.metal);
    for (const x of [23, 39]) { this.box(g, x, 27, 9, 8, top, top + 3, this.mat('#c9ced6', { metalness: 0.5, roughness: 0.4 })); this.cyl(g, x + 4.5, 31, 2, top + 3, top + 4.5, this.mat('#2a2e36'), 12); }
    const chip = this.mesh(new T.BoxGeometry(16, 3, 16), this.mat('#23262c', { roughness: 0.4 }), g, 35.5, top + 1.5, 55); chip.rotation.y = Math.PI / 4;
    this.box(g, 27, 78, 17, 6, top, top + 3, this.mat('#c2413b'));
    const led = this.mat('#15254a', { emissive: '#3d8bff', emissiveIntensity: 0 });
    this.box(g, 33.5, 69, 4, 4, top, top + 1.5, led);
    this.live(c, (s) => { led.emissiveIntensity = s.led ? 1.5 : 0; });
    const S = 8, print = this.tex(d.w * S, d.h * S, (x) => {
      x.scale(S, S); x.fillStyle = '#e7f0ff'; x.textBaseline = 'middle';
      x.font = '600 5.5px ui-monospace, Menlo, monospace';
      for (const p of d.pins) { const left = p.x < d.w / 2; x.textAlign = left ? 'left' : 'right'; x.fillText(p.label, left ? p.x + 5 : p.x - 5, p.y + 0.3); }
      x.font = '600 4px ui-monospace, Menlo, monospace'; x.textAlign = 'center';
      x.fillText('BOOT', 27.5, 39.5); x.fillText('RST', 43.5, 39.5);
    });
    this.mesh(new T.PlaneGeometry(d.w, d.h), this.mat('#ffffff', { map: print, transparent: true, roughness: 0.6 }), g, d.w / 2, top + 0.05, d.h / 2, false).rotation.x = -Math.PI / 2;
  }

  build_dht22(g, c) {
    // the DHT22 module as in the reference photos: a red board with a three-pin header, and a white housing with vented slats on top
    this.box(g, 2, 2, 36, 60, 0, 2, this.mat('#c62828', { roughness: 0.5 }));
    const white = this.mat('#eeeee6', { roughness: 0.7 });
    this.box(g, 4, 6, 32, 42, 2, 15, white);
    for (let i = 0; i < 6; i++) this.box(g, 4, 6 + i * 7, 32, 3, 15, 18, white);
    for (const x of [10, 20, 30]) this.leg(g, x, 55, x, 72);
  }

  build_ldr(g, c) {
    this.box(g, 1, 1, 42, 46, 0, 3, this.mat('#1f4fa3'));
    const face = this.tex(88, 88, (x) => {
      x.fillStyle = '#e8a65a'; x.beginPath(); x.arc(44, 44, 44, 0, Math.PI * 2); x.fill();
      x.strokeStyle = '#7a3d12'; x.lineWidth = 5; x.beginPath(); x.moveTo(14, 30);
      for (let i = 0; i < 5; i++) { x.lineTo(74, 30 + i * 8); x.lineTo(14, 34 + i * 8); }
      x.stroke();
    });
    this.cyl(g, 22, 17, 11, 3, 6, this.mat('#e8a65a'));
    const top = this.mesh(new THREE.CircleGeometry(11, 32), this.mat('#ffffff', { map: face }), g, 22, 6.05, 17, false);
    top.rotation.x = -Math.PI / 2;
    const glow = this.glow(g, 22, 14, 17, 50, '#ffe680');
    for (const x of [10, 22, 34]) this.leg(g, x, 47, x, 62);
    this.live(c, () => { glow.material.opacity = (+c.props.light) * 0.55; });
  }

  build_pir(g, c) {
    this.box(g, 1, 4, 54, 48, 0, 3, this.mat('#2f7d3a'));
    const dome = this.mesh(new THREE.SphereGeometry(19, 32, 16, 0, Math.PI * 2, 0, Math.PI / 2), this.mat('#f3f4f0', { roughness: 0.85, transparent: true, opacity: 0.96 }), g, 28, 3, 26);
    dome.scale.y = 0.85;
    const led = this.cyl(g, 48, 9, 2.5, 3, 4.5, this.mat('#5a1a20', { emissive: '#ff3344', emissiveIntensity: 0 }), 12);
    const glow = this.glow(g, 48, 7, 9, 22, '#ff3344');
    for (const x of [14, 28, 42]) this.leg(g, x, 52, x, 66);
    this.live(c, () => { const m = !!c.props.motion; led.material.emissiveIntensity = m ? 2 : 0; glow.material.opacity = m ? 0.8 : 0; });
  }

  build_buzzer(g, c) {
    const T = THREE;
    // a Ø12 mm buzzer standing over its two legs
    const Z = 62, Y = LEGS.buzzer;
    this.cyl(g, 22, Z, 20, Y, Y + 14, this.mat('#1c1e22', { roughness: 0.45 }), 40);
    const ring = this.mesh(new T.TorusGeometry(13, 1, 8, 36), this.mat('#33363d'), g, 22, Y + 14, Z, false); ring.rotation.x = Math.PI / 2;
    this.cyl(g, 22, Z, 3.5, Y + 13.6, Y + 14.1, this.mat('#000'), 16);
    const wm = new T.MeshBasicMaterial({ color: '#ffd60a', transparent: true, opacity: 0, depthWrite: false }); this.disp.push(wm);
    const waves = [0, 1, 2].map(() => { const w = this.mesh(new T.TorusGeometry(1, 0.06, 6, 40), wm.clone(), g, 22, Y + 16, Z, false); this.disp.push(w.material); w.rotation.x = Math.PI / 2; return w; });
    this.live(c, (s) => {
      const on = s.f > 0; const t = performance.now() / 700;
      waves.forEach((w, i) => {
        const p = (t + i / 3) % 1;
        w.scale.setScalar(22 + p * 26); w.material.opacity = on ? 0.8 * (1 - p) : 0;
      });
    });
  }

  build_servo(g, c) {
    // an SG90 micro servo as in the reference photos: a translucent blue case 23 × 12 mm and 22 mm tall, a mounting flange near the top, and one white horn on the shaft
    const blue = this.mat('#2a6fe0', { transparent: true, opacity: 0.9, roughness: 0.4 });
    this.box(g, 4, 4, 91, 48, 0, 89, blue);
    this.box(g, 0, 4, 100, 48, 60, 70, blue);
    const white = this.mat('#ffffff', { roughness: 0.5 });
    const horn = new THREE.Group(); horn.position.set(30, 89, 28); g.add(horn);
    this.cyl(horn, 0, 0, 4, 0, 4, white, 16);
    const arm = this.mesh(new THREE.BoxGeometry(6, 2.5, 56), white, horn, 0, 2.5, -20);
    arm.position.set(0, 2.5, -20);
    // cable: brown/red/orange from the case to the pins
    [['#6b3e1f', 20], ['#d63b3b', 28], ['#f08a24', 36]].forEach(([col, z]) => this.rod(g, [0, PIN_TOP - 1, z], [20, 8, z], 1.4, this.mat(col)));
    this.live(c, (s) => { horn.rotation.y = -((s.angle ?? 90) - 90) * DEG; });
  }


  // TO-92: half-cylinder standing on three legs, flat (marked) face toward the viewer.
  build_to92(g, c, mark) {
    // a TO-92 package standing over its three legs (1.27 mm apart): a 4.7 mm wide, 4.8 mm tall half-round body with
    // the type printed on its flat face
    const T = THREE, Z = 62, Y = LEGS[c.type] ?? 12;
    const bm = this.mat('#23262d', { roughness: 0.5 });
    this.mesh(new T.CylinderGeometry(9.25, 9.25, 19, 28, 1, false, Math.PI / 2, Math.PI), bm, g, 15, Y + 9.5, Z);
    this.box(g, 5.75, Z - 0.02, 18.5, 0.04, Y, Y + 19, bm);
    const face = this.tex(148, 152, (x) => {
      x.fillStyle = '#23262d'; x.fillRect(0, 0, 148, 152);
      x.fillStyle = '#c4cbd8'; x.textAlign = 'center'; x.font = '600 30px system-ui, sans-serif'; x.fillText(mark, 74, 62);
      x.font = '22px system-ui, sans-serif'; x.fillText(c.type.toUpperCase(), 74, 100);
    });
    this.mesh(new T.PlaneGeometry(18.5, 19), this.mat('#ffffff', { map: face, roughness: 0.5 }), g, 15, Y + 9.5, Z + 0.05, false);
    const dotM = this.mat('#0f3d1d', { emissive: '#22c55e', emissiveIntensity: 0 });
    this.cyl(g, 21, Z - 4, 1.2, Y + 19, Y + 19.6, dotM, 10);
    const glow = this.glow(g, 21, Y + 21, Z - 4, 12, '#22c55e');
    this.live(c, (s) => { const on = s.on || 0; dotM.emissiveIntensity = on * 2; glow.material.opacity = on * 0.8; });
  }
  build_npn(g, c) { this.build_to92(g, c, '2N2222'); }
  build_pnp(g, c) { this.build_to92(g, c, '2N2907'); }
  build_nmos(g, c) { this.build_to92(g, c, '2N7000'); }

  build_diode(g, c) {
    // an axial diode on legs bent down over its pins: a glass 1N4148 (DO-35), or a black plastic body with a silver
    // band for the rectifiers; the band marks the cathode
    const T = THREE, Y = LEGS.diode;
    this.rod(g, [15, Y, 8], [55, Y, 8], 0.8, this.M.lead);
    for (const x of [15, 55]) this.mesh(new T.SphereGeometry(0.8, 8, 6), this.M.lead, g, x, Y, 8, false);
    const bodyM = this.mat('#c98a3a', { transparent: true, opacity: 0.85, roughness: 0.12 });
    const body = this.mesh(new T.CylinderGeometry(3.75, 3.75, 16, 24), bodyM, g, 35, Y, 8); body.rotation.z = Math.PI / 2;
    const bandM = this.mat('#222');
    const band = this.mesh(new T.CylinderGeometry(3.8, 3.8, 2.5, 24), bandM, g, 39.5, Y, 8); band.rotation.z = Math.PI / 2;
    let last = '';
    this.live(c, () => {
      const m = String(c.props.model); if (m === last) return; last = m;
      const glass = m === '1N4148';
      bodyM.color.set(glass ? '#c98a3a' : '#1d1f24'); bodyM.opacity = glass ? 0.85 : 1; bodyM.roughness = glass ? 0.12 : 0.5; bandM.color.set(glass ? '#222' : '#cfd4dc');
      body.scale.set(glass ? 1 : 1.3, 1, glass ? 1 : 1.3); band.scale.set(glass ? 1 : 1.3, 1, glass ? 1 : 1.3);
    });
  }

  // DIP-8 chip: pins along the long edges, notch on the left.
  build_opamp(g, c) {
    const T = THREE;
    this.box(g, 0, 12, 64, 36, 4, 12, this.mat('#1d1f24', { roughness: 0.5 }));
    this.cyl(g, 0, 30, 5, 11.9, 12.05, this.mat('#33363d'), 16);
    this.cyl(g, 9, 41, 2, 11.95, 12.1, this.mat('#33363d'), 12);
    const top = this.tex(256, 144, (x) => {
      x.fillStyle = '#1d1f24'; x.fillRect(0, 0, 256, 144);
      x.fillStyle = '#c4cbd8'; x.textAlign = 'center'; x.font = '600 34px system-ui, sans-serif'; x.fillText('LM358', 128, 66);
      x.font = '20px system-ui, sans-serif'; x.fillStyle = '#8b93a1'; x.fillText('op-amp', 128, 100);
    });
    const label = this.mesh(new T.PlaneGeometry(40, 22), this.mat('#ffffff', { map: top, transparent: true }), g, 34, 12.1, 30, false);
    label.rotation.x = -Math.PI / 2;
    const leg = this.M.lead;
    for (let i = 0; i < 4; i++) {
      const x = 8 + i * 16;
      this.box(g, x - 2.5, 48, 5, 4, 5, 7, leg); this.box(g, x - 1.5, 51, 3, 9, 0, 7, leg);
      this.box(g, x - 2.5, 8, 5, 4, 5, 7, leg); this.box(g, x - 1.5, 0, 3, 9, 0, 7, leg);
    }
  }

  /** Any DIP logic chip: body, notch, label and a leg for every pin at its real position. */
  build_dip(g, c, d) {
    const T = THREE, w = d.w;
    this.box(g, 0, 12, w, 36, 4, 12, this.mat('#1d1f24', { roughness: 0.5 }));
    this.cyl(g, 0, 30, 5, 11.9, 12.05, this.mat('#33363d'), 16);
    const name = d.name.split(' ')[0];
    const top = this.tex(512, 144, (x) => {
      x.fillStyle = '#1d1f24'; x.fillRect(0, 0, 512, 144);
      x.fillStyle = '#c4cbd8'; x.textAlign = 'center'; x.font = '600 44px system-ui, sans-serif'; x.fillText(name, 256, 70);
      x.font = '24px system-ui, sans-serif'; x.fillStyle = '#8b93a1'; x.fillText(d.name.slice(name.length + 1), 256, 112);
    });
    const label = this.mesh(new T.PlaneGeometry(Math.min(w - 12, 100), 26), this.mat('#ffffff', { map: top, transparent: true }), g, w / 2 + 3, 12.1, 30, false);
    label.rotation.x = -Math.PI / 2;
    for (const p of d.pins) {
      const z0 = p.y === 0 ? 8 : 48;
      this.box(g, p.x - 2.5, z0, 5, 4, 5, 7, this.M.lead);
      this.box(g, p.x - 1.5, p.y === 0 ? 0 : 51, 3, 9, 0, 7, this.M.lead);
    }
  }

  build_capacitor(g, c) {
    // over its two legs: an electrolytic can (Ø5 × 11 mm, blue sleeve, the stripe marks the − leg, a scored vent on
    // top), or for 100 nF a ceramic disc (Ø5 mm, 2.5 mm thick)
    const T = THREE, X = 15, Z = 56, Y = LEGS.capacitor;
    const elec = this.mat('#1f4fa8', { roughness: 0.3 }), stripe = this.mat('#b8c9ea', { roughness: 0.4 });
    const can = new T.Group(); g.add(can);
    this.cyl(can, X, Z, 9.3, Y - 1, Y, this.mat('#17191d'), 28);
    this.cyl(can, X, Z, 9.85, Y, Y + 43, elec, 32);
    const st = this.mesh(new T.CylinderGeometry(9.95, 9.95, 41, 28, 1, true, -0.35, 0.7), stripe, can, X, Y + 21.5, Z); st.rotation.y = Math.PI / 2;
    this.cyl(can, X, Z, 9.2, Y + 43, Y + 43.5, this.M.metal, 32);
    for (const r of [0, Math.PI / 2]) { const v = this.mesh(new T.BoxGeometry(14, 0.2, 0.7), this.mat('#7d848e'), can, X, Y + 43.55, Z, false); v.rotation.y = r + Math.PI / 4; }
    const disc = new T.Group(); g.add(disc);
    const dm = this.mesh(new T.SphereGeometry(10, 24, 14), this.mat('#d99a2b', { roughness: 0.5 }), disc, X, Y + 18, Z); dm.scale.set(1, 1, 0.45);
    for (const x of [10, 20]) this.cyl(disc, x, Z, 0.9, Y, Y + 12, this.M.lead, 8);
    let last = '';
    this.live(c, () => { const v = String(c.props.value); if (v === last) return; last = v; const ceramic = v === '100nF'; can.visible = !ceramic; disc.visible = ceramic; });
  }

  build_uno(g, c, d) {
    // An Arduino Uno R3, 68.6 × 53.4 mm, with the outline and mounting holes of Arduino's drawing: the USB-B socket and
    // the barrel jack on the left, four socket strips along the long edges, the ATmega328P in its socket, the USB chip
    // (ATmega16U2) turned 45° with its crystal, two capacitors, the regulator, two ICSP headers and the reset button.
    const T = THREE, Y0 = UNO_PCB_Y0, Y1 = Y0 + PCB_T;
    const black = this.mat('#1d1f24', { roughness: 0.6 }), sm = this.M.metal;
    this.pcb(g, d.outline, d.holes.map(([x, z]) => [x, z, 6.3]), Y0, Y1, this.mat('#0b6d8c', { roughness: 0.6 }));
    // socket strips, with a square hole per pin; the solder tails under the board are what it rests on
    for (const [x0, n, z] of d.headers) {
      this.box(g, x0 - 5, z - 5, n * 10, 10, Y1, UNO_SOCKET_TOP, black);
      for (let i = 0; i < n; i++) { this.box(g, x0 + i * 10 - 1.6, z - 1.6, 3.2, 3.2, UNO_SOCKET_TOP - 0.05, UNO_SOCKET_TOP + 0.06, this.mat('#050506')); this.box(g, x0 + i * 10 - 1, z - 1, 2, 2, 0, Y0, this.M.lead); }
    }
    // USB-B socket (12 × 16 × 11 mm) and barrel jack (9 × 14 × 11 mm): both overhang the left edge
    this.box(g, -25, 36.5, 63.5, 49.5, Y1, Y1 + 43, sm);
    this.box(g, -25.3, 44, 0.6, 34.5, Y1 + 6, Y1 + 37, this.mat('#2b2f37'));
    this.box(g, -6, 164.5, 55, 31.5, Y1, Y1 + 43, black);
    const jack = this.mesh(new T.CylinderGeometry(12.5, 12.5, 0.8, 24), this.mat('#050506'), g, -6.2, Y1 + 25, 180.25, false); jack.rotation.z = Math.PI / 2;
    const pinJ = this.mesh(new T.CylinderGeometry(4, 4, 24, 12), sm, g, 5.5, Y1 + 25, 180.25, false); pinJ.rotation.z = Math.PI / 2;
    // ATmega328P (DIP-28) in its socket: legs on the 2.54 mm grid, the rows 7.62 mm apart
    this.box(g, 112, 139, 140, 32, Y1, Y1 + 12, this.mat('#15171b', { roughness: 0.8 }));
    this.box(g, 112, 141, 140, 28, Y1 + 14, Y1 + 27, black);
    for (let i = 0; i < 14; i++) for (const z of [140, 170]) { this.box(g, 117 + i * 10 - 2, z - 0.6, 4, 1.2, Y1 + 12, Y1 + 21, this.M.lead); this.box(g, 117 + i * 10 - 2, Math.min(z, z + (z < 155 ? 1.5 : -1.5)), 4, 2.1, Y1 + 20, Y1 + 21.2, this.M.lead); }
    this.print(g, d.w, d.h, Y1 + 27.06, (x) => { x.fillStyle = '#c4cbd8'; x.textAlign = 'center'; x.textBaseline = 'middle'; x.font = '600 8px system-ui, sans-serif'; x.fillText('ATmega328P', 182, 155.5); x.beginPath(); x.arc(112, 155, 4, -Math.PI / 2, Math.PI / 2); x.fillStyle = '#33363d'; x.fill(); });
    // the USB chip (TQFP-32, 7 mm) turned 45°, the 16 MHz crystal (HC-49S), regulator (SOT-223), two 6.3 mm capacitors
    const u2 = this.mesh(new T.BoxGeometry(28, 4, 28), black, g, 100, Y1 + 2, 66); u2.rotation.y = Math.PI / 4;
    this.box(g, 53, 92, 27, 18, Y1, Y1 + 14, sm); for (const x of [53, 80]) this.cyl(g, x, 101, 9, Y1, Y1 + 14, sm, 20);
    this.box(g, 12, 114, 26, 14, Y1, Y1 + 6.3, black); this.box(g, 19, 109, 12, 5, Y1, Y1 + 1.6, sm);
    for (const x of [72, 98]) {
      this.box(g, x - 13, 157, 26, 26, Y1, Y1 + 2, black);
      this.cyl(g, x, 170, 12.4, Y1 + 2, Y1 + 23, this.mat('#d5d9df', { metalness: 0.8, roughness: 0.25 }), 28);
      const mark = this.mesh(new T.CylinderGeometry(12.4, 12.4, 0.15, 28, 1, false, Math.PI, Math.PI / 2), this.mat('#2b2f37'), g, x, Y1 + 23.1, 170, false); mark.raycast = () => {};
    }
    // ICSP headers (2 × 3 pins) for the two chips, and the reset button
    this.pinHeader(g, [64, 74, 84].flatMap((x) => [[x, 32], [x, 42]]), Y1, Y1 + 34);
    this.pinHeader(g, [250, 260].flatMap((x) => [[x, 85], [x, 95], [x, 105]]), Y1, Y1 + 34);
    this.box(g, 16, 3, 24, 24, Y1, Y1 + 13, sm); this.cyl(g, 28, 15, 6, Y1 + 13, Y1 + 17, this.mat('#a4372f', { roughness: 0.5 }), 16);
    // on-board LEDs
    const leds = [[128, 38, '#ffb020', 'L'], [128, 50, '#ffb020', 'tx'], [128, 62, '#ffb020', 'rx'], [224, 62, '#22c55e', 'on']].map(([x, z, col, k]) => {
      const m = this.mat('#2a3238', { emissive: col, emissiveIntensity: 0 });
      this.box(g, x - 4, z - 2, 8, 4, Y1, Y1 + 2.4, m);
      return { k, m, glow: this.glow(g, x, Y1 + 5, z, 18, col) };
    });
    // silkscreen
    this.print(g, d.w, d.h, Y1 + 0.06, (x) => {
      x.fillStyle = '#e6f3f7'; x.textAlign = 'center'; x.font = '800 22px system-ui, sans-serif'; x.fillText('UNO', 182, 108);
      x.font = '600 6.5px system-ui, sans-serif'; x.fillText('R3 · ATmega328P · 16 MHz', 182, 121);
      x.font = '600 5px ui-monospace, monospace';
      for (const p of d.pins) x.fillText(p.label.replace('GND', 'G').replace('IOREF', 'IO').replace('RESET', 'RS').replace('AREF', 'AR'), p.x, p.y < d.h / 2 ? 23.5 : 189.5);
      x.textAlign = 'left'; for (const [lx, lz, l] of [[136, 40, 'L'], [136, 52, 'TX'], [136, 64, 'RX'], [232, 64, 'ON']]) x.fillText(l, lx, lz);
      x.textAlign = 'center'; x.font = '600 4px system-ui, sans-serif'; x.fillText('RESET', 28, 32); x.fillText('ICSP', 255, 116);
    });
    this.live(c, (s) => { for (const l of leds) { const on = l.k === 'L' ? s.L : l.k === 'tx' ? s.tx : l.k === 'on' ? s.on : 0; l.m.emissiveIntensity = on ? 1.8 : 0; l.glow.material.opacity = on ? 0.7 : 0; } });
  }

  build_motor(g, c) {
    const T = THREE;
    const can = this.mesh(new T.CylinderGeometry(15, 15, 40, 28), this.M.metal, g, 30, 18, 30); can.rotation.x = Math.PI / 2;
    this.box(g, 8, 44, 44, 6, 3, 33, this.mat('#2b2f37'));
    const shaft = new T.Group(); shaft.position.set(30, 18, 8); g.add(shaft);
    this.cyl(shaft, 0, 0, 1.2, 0, 10, this.M.lead, 10).rotation.x = Math.PI / 2;
    const blade = this.mesh(new T.BoxGeometry(34, 4, 1.5), this.mat('#e5484d'), shaft, 0, 0, -8);
    for (const x of [22, 38]) { this.rod(g, [x, 6, 50], [x, 1, 50], 0.8, this.M.lead); this.leg(g, x, 50, x, 72); }
    this.live(c, (s) => { blade.rotation.z = -(s.angle || 0); });
  }

  build_relay(g, c) {
    this.box(g, 1, 4, 64, 44, 0, 30, this.mat('#2163d6', { roughness: 0.45 }));
    const label = this.tex(256, 176, (x) => { x.fillStyle = '#2163d6'; x.fillRect(0, 0, 256, 176); x.fillStyle = '#e8eefc'; x.textAlign = 'center'; x.font = '600 34px system-ui, sans-serif'; x.fillText('RELAY', 128, 74); x.font = '24px system-ui, sans-serif'; x.fillText('5V DC · 10A 250VAC', 128, 116); });
    const top = this.mesh(new THREE.PlaneGeometry(60, 40), this.mat('#ffffff', { map: label }), g, 33, 30.05, 26, false); top.rotation.x = -Math.PI / 2;
    for (const x of [8, 20, 34, 46, 58]) this.leg(g, x, 48, x, 60);
    const dot = this.mat('#0f3d1d', { emissive: '#22c55e', emissiveIntensity: 0 });
    this.cyl(g, 58, 10, 2, 30, 30.6, dot, 10);
    this.live(c, (s) => { dot.emissiveIntensity = s.on ? 2 : 0; });
  }

  build_lcd(g, c) {
    const T = THREE;
    // underside: PCF8574 I2C "backpack" (texture rows are 86 - z because the -Y face is flipped)
    const back = this.tex(888, 344, (x) => {
      x.scale(4, 4); x.translate(-14, 0);
      x.fillStyle = '#1f6a35'; x.fillRect(14, 0, 222, 86);
      x.fillStyle = '#d8b24a';
      for (let i = 0; i < 16; i++) { x.beginPath(); x.arc(40 + i * 8, 86 - 6, 2, 0, Math.PI * 2); x.fill(); }
      x.fillStyle = '#1d3f8f'; x.fillRect(16, 86 - 72, 80, 56);
      x.fillStyle = '#111'; x.fillRect(40, 86 - 50, 28, 14);
      x.fillStyle = '#c4cbd8'; x.font = '600 4px ui-monospace, monospace'; x.textAlign = 'center'; x.fillText('PCF8574T', 54, 86 - 42);
      x.fillStyle = '#2f6fe0'; x.fillRect(74, 86 - 66, 16, 16); x.fillStyle = '#f2f2f2'; x.beginPath(); x.arc(82, 86 - 58, 5, 0, Math.PI * 2); x.fill();
      x.fillStyle = '#111'; x.fillRect(80.8, 86 - 63, 2.4, 10);
      x.fillStyle = '#c4cbd8'; x.font = '600 4.5px system-ui, sans-serif'; x.textAlign = 'left';
      ['GND', 'VCC', 'SDA', 'SCL'].forEach((l, i) => { x.fillText(l, 22, 86 - (22 + i * 12) + 1.5); });
      x.fillText('0x27', 42, 86 - 26); x.fillText('LED', 74, 86 - 24);
      x.fillStyle = '#111'; x.fillRect(70, 86 - 30, 8, 4);
      x.fillStyle = '#c4cbd8'; x.textAlign = 'center'; x.font = '700 7px system-ui, sans-serif'; x.fillText('LCD1602 · I2C', 165, 86 - 40);
    });
    const lg = this.mat('#1f6a35');
    this.mesh(new T.BoxGeometry(222, 3, 86), [lg, lg, lg, this.mat('#ffffff', { map: back }), lg, lg], g, 125, 1.5, 43);
    for (const [x, z] of [[24, 8], [226, 8], [24, 78], [226, 78]]) this.cyl(g, x, z, 3, 3, 3.3, this.mat('#0f3a1b'), 12);
    this.box(g, 30, 14, 196, 58, 3, 9, this.mat('#111111', { roughness: 0.5 }));
    for (const z of [22, 34, 46, 58]) this.rod(g, [0, PIN_TOP - 1, z], [16, 2.5, z], 0.9, this.M.lead);
    const W = 752, H = 200;
    const tex = this.tex(W, H, () => {});
    const screen = this.mesh(new T.PlaneGeometry(188, 50), (() => { const m = new T.MeshBasicMaterial({ map: tex }); this.disp.push(m); return m; })(), g, 128, 9.05, 43, false);
    screen.rotation.x = -Math.PI / 2;
    let last = null;
    this.live(c, (s) => {
      const L = s.lcd; const on = !!(L && L.backlight);
      const rows = L && L.display && s.wired ? L.buf.map((r) => r.join('')) : null;
      const key = `${on}|${!!L}|${rows ? rows.join('\n') : ''}`;
      if (key === last) return; last = key;
      const x = tex.image.getContext('2d'); const k = 4;
      x.setTransform(k, 0, 0, k, 0, 0);
      const bg = on ? '#9fd14a' : L ? '#4c6b22' : '#2f4416', fg = on ? '#14240a' : '#0d1806';
      x.fillStyle = bg; x.fillRect(0, 0, 188, 50);
      x.globalAlpha = on ? 0.07 : 0.14; x.fillStyle = fg;
      for (let r = 0; r < 2; r++) for (let i = 0; i < 16; i++) x.fillRect(6 + i * 11, 8 + r * 22, 9.5, 17);
      x.globalAlpha = 1;
      if (rows) {
        x.font = '15px ui-monospace, Menlo, Consolas, monospace'; x.textBaseline = 'middle'; x.textAlign = 'center';
        rows.forEach((row, r) => [...row].forEach((ch, i) => x.fillText(ch, 6 + i * 11 + 4.75, 8 + r * 22 + 9.5)));
      }
      tex.needsUpdate = true;
    });
  }

  /** Page coordinates of a 3D point (used by end-to-end tests). */
  screenPoint(x, y, z) {
    const v = new THREE.Vector3(x, y, z).project(this.camera); const r = this.el.getBoundingClientRect();
    return { x: r.left + (v.x + 1) / 2 * r.width, y: r.top + (1 - v.y) / 2 * r.height };
  }

  // ---------- interaction ----------
  setRay(e) {
    const r = this.el.getBoundingClientRect();
    this.ptr.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    this.ray.setFromCamera(this.ptr, this.camera);
  }

  /** Where the pointer is on the board (y = 0): diagram x is world x, diagram y is world z. */
  planePoint(e) {
    this.setRay(e);
    return this.ray.ray.intersectPlane(this.ground, new THREE.Vector3());
  }

  /** The diagram point the camera looks at: where a part added from the palette lands. */
  centerPoint() { const t = this.controls.target; return { x: t.x, y: t.z }; }

  partGroup(id) { return this.root.children.find((o) => o.userData.compId === id) || null; }

  hit(e) {
    this.setRay(e);
    const hits = this.ray.intersectObjects(this.picks, true);
    for (const h of hits) {
      let o = h.object;
      if (o.userData.pinRef) return { kind: 'pin', ref: o.userData.pinRef };
      while (o && !o.userData.compId && !o.userData.wireId) o = o.parent;
      if (o && o.userData.compId) {
        // A part that stands over its own legs hides them from above: a click in line with one of its pins is for
        // that pin. (Not while the simulation runs, when a click on a button or a switch works it.)
        const c = this.app.project.components.find((x) => x.id === o.userData.compId), d = c && DEFS[c.type];
        const own = d && legTop(c, d) !== null && !(this.app.sim.running && d.interactive)
          && hits.find((x) => x.object.userData.pinRef && x.object.userData.pinRef.startsWith(c.id + ':'));
        if (own) return { kind: 'pin', ref: own.object.userData.pinRef };
        const p = o.userData.pivot.worldToLocal(h.point.clone()); return { kind: 'comp', id: o.userData.compId, lx: p.x, ly: p.z };
      }
      if (o) return { kind: 'wire', id: o.userData.wireId };
    }
    return null;
  }

  pressable(h) {
    if (!h || h.kind !== 'comp') return false;
    const c = this.app.project.components.find((x) => x.id === h.id);
    if (!c) return false;
    const d = DEFS[c.type];
    if (d.interactive === 'keys') { h.key = d.keyAt(c, h.lx, h.ly); return !!h.key; }
    if (d.interactive === 'toggle') return true;
    return d.interactive === 'press';
  }

  onDown(e) {
    if (e.button !== 0 && e.pointerType === 'mouse') { this.down = null; return; }
    const h = this.hit(e);
    this.down = { x: e.clientX, y: e.clientY, h };
    if (h && h.kind === 'pin') { this.down = null; this.app.canvas.clickPin(h.ref); this.syncOverlay(); return; }
    if (this.app.sim.running && this.pressable(h)) {
      this.controls.enabled = false;
      const tc = this.app.project.components.find((x) => x.id === h.id);
      if (tc && DEFS[tc.type].interactive === 'toggle') { tc.props.on = !tc.props.on; this.app.sim.syncProject(); this.app.save(); this.app.canvas.renderDynamic(); this.controls.enabled = true; return; }
      this.pressing = h.id; this.pressKey = h.key; this.app.sim.setPressed(h.id, true, h.key); this.app.canvas.renderDynamic();
      this.app.canvas.select({ kind: 'comp', id: h.id });
      return;
    }
    const c = h && h.kind === 'comp' ? this.app.project.components.find((x) => x.id === h.id) : null;
    const p = c && this.planePoint(e);
    if (p) { // drag a part along the board; the offset keeps the grab point under the pointer
      this.drag = { id: c.id, dx: p.x - c.x, dz: p.z - c.y, sx: e.clientX, sy: e.clientY, moved: false };
      this.controls.enabled = false;
      this.app.canvas.select({ kind: 'comp', id: c.id });
    }
  }

  onUp(e) {
    const d = this.down; this.down = null;
    if (this.pressing) { this.release(); return; }
    if (this.drag) {
      const dr = this.drag; this.drag = null; this.controls.enabled = true;
      const c = dr.moved && this.app.project.components.find((x) => x.id === dr.id);
      if (c) { this.app.canvas.endMove(c); return; }
    }
    if (!d || !this.active || e.target !== this.el) return;
    if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5) { this.app.canvas.cancelWire(); this.app.canvas.select(d.h); }
  }

  dragMove(e) {
    const dr = this.drag;
    if (!dr.moved && Math.hypot(e.clientX - dr.sx, e.clientY - dr.sy) < 4) return;
    const p = this.planePoint(e); if (!p) return;
    dr.moved = true;
    const c = this.app.project.components.find((x) => x.id === dr.id); if (!c) return;
    c.x = Math.round((p.x - dr.dx) / 5) * 5; c.y = Math.round((p.z - dr.dz) / 5) * 5;
    const g = this.partGroup(c.id), d = DEFS[c.type];
    if (g) { g.position.x = c.x + d.w / 2; g.position.z = c.y + d.h / 2; }
    this.linksDirty = true; // the wires and pin targets follow the part
    this.app.canvas.updateComp(c); this.app.canvas.scheduleWires();
  }

  /** Selection outline and the pin a wire starts from, drawn to match the 2D diagram. */
  syncOverlay() {
    const cv = this.app.canvas, sel = cv.sel;
    const key = `${sel ? sel.kind + ':' + sel.id : ''}|${cv.wireStart || ''}`;
    if (key === this.overlayKey) { if (this.selBox) this.selBox.update(); return; }
    this.overlayKey = key;
    if (this.selBox) { this.root.remove(this.selBox); this.selBox = null; }
    if (this.pendRing) { this.root.remove(this.pendRing); this.pendRing.geometry.dispose(); this.pendRing = null; }
    if (sel && sel.kind === 'comp') { const g = this.partGroup(sel.id); if (g) { this.selBox = new THREE.BoxHelper(g, 0xf5a524); this.root.add(this.selBox); } }
    const at = cv.wireStart && cv.pinPos(cv.wireStart);
    if (at) {
      const q = this.pinTop(at);
      this.pendRing = new THREE.Mesh(new THREE.SphereGeometry(3.4, 14, 10), new THREE.MeshBasicMaterial({ color: 0xf5a524 }));
      this.pendRing.position.set(q.x, q.y + 2, q.z); this.root.add(this.pendRing);
    }
  }

  release() {
    if (this.pressing) { this.app.sim.setPressed(this.pressing, false, this.pressKey); this.pressing = null; this.pressKey = undefined; this.app.canvas.renderDynamic(); }
    if (this.controls) this.controls.enabled = true;
  }

  onMove(e) {
    if (this.drag) { this.dragMove(e); return; }
    if (this.down || (this._mt && performance.now() - this._mt < 50)) return;
    this._mt = performance.now();
    const h = this.hit(e);
    this.el.style.cursor = this.app.sim.running && this.pressable(h) ? 'pointer' : h ? 'default' : '';
  }
}

// Library-driven parts (OLED, LED strips, keypad…): a slab whose top face shows the part's own 2D
// drawing, redrawn whenever its state changes (so the OLED, LEDs and digits update live in 3D too).
// the height of a breadboard: parts plugged into it stand on its top (8.5 mm)
const BREADBOARD_H = 33.5;
export { View3D };
