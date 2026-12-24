// Powder Run renderer: raw WebGL1, low-poly meshes built in code, no textures.
(function (root) {
  "use strict";
  const rgb = (h) => [(h >> 16 & 255) / 255, (h >> 8 & 255) / 255, (h & 255) / 255];

  // ---- mesh building: flat-shaded triangles, 9 floats per vertex -------------
  class Mesh {
    constructor() { this.v = []; }
    tri(a, b, c, col, mid) {
      const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], w = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      let n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
      const l = Math.hypot(...n) || 1;
      n = n.map((q) => q / l);
      if (mid) { // point outwards from the shape's middle
        const o = (a[0] - mid[0]) * n[0] + (a[1] - mid[1]) * n[1] + (a[2] - mid[2]) * n[2];
        if (o < 0) n = n.map((q) => -q);
      } else if (n[1] < 0) n = n.map((q) => -q);
      for (const p of [a, b, c]) this.v.push(p[0], p[1], p[2], n[0], n[1], n[2], col[0], col[1], col[2]);
      return this;
    }
    quad(a, b, c, d, col, mid) { return this.tri(a, b, c, col, mid).tri(a, c, d, col, mid); }
    box(x, y, z, w, h, d, col, tilt) {
      const s = Math.sin(tilt || 0), k = Math.cos(tilt || 0), p = [];
      for (let i = 0; i < 8; i++) {
        const py = (i & 2 ? h : -h) / 2, pz = (i & 4 ? d : -d) / 2;
        p.push([x + (i & 1 ? w : -w) / 2, y + py * k - pz * s, z + py * s + pz * k]);
      }
      for (const f of [[0, 1, 3, 2], [4, 5, 7, 6], [0, 1, 5, 4], [2, 3, 7, 6], [0, 2, 6, 4], [1, 3, 7, 5]]) {
        this.quad(p[f[0]], p[f[1]], p[f[2]], p[f[3]], col, [x, y, z]);
      }
      return this;
    }
    // Ring stack from (y0,r0) to (y1,r1); a cone when r1 is 0.
    cone(x, y0, z, r0, y1, r1, n, col, turn) {
      const mid = [x, (y0 + y1) / 2, z], at = (i, y, r) => {
        const a = (i / n) * Math.PI * 2 + (turn || 0);
        return [x + Math.cos(a) * r, y, z + Math.sin(a) * r];
      };
      for (let i = 0; i < n; i++) {
        this.quad(at(i, y0, r0), at(i + 1, y0, r0), at(i + 1, y1, r1), at(i, y1, r1), col, mid);
        this.tri(at(i, y0, r0), at(i + 1, y0, r0), [x, y0, z], col, mid);
        if (r1) this.tri(at(i, y1, r1), at(i + 1, y1, r1), [x, y1, z], col, mid);
      }
      return this;
    }
    ball(x, y, z, rx, ry, rz, col, n, rough) {
      n = n || 7;
      const m = Math.max(4, n - 2), mid = [x, y, z], at = (i, j) => {
        const a = ((i % n) / n) * Math.PI * 2, b = (j / m) * Math.PI;
        const k = rough && j && j < m ? 1 + rough * Math.sin((i % n) * 12.9 + j * 78.2) : 1;
        return [x + Math.cos(a) * Math.sin(b) * rx * k, y + Math.cos(b) * ry * k, z + Math.sin(a) * Math.sin(b) * rz * k];
      };
      for (let i = 0; i < n; i++) for (let j = 0; j < m; j++) {
        if (j) this.tri(at(i, j), at(i + 1, j), at(i, j + 1), col, mid);
        if (j < m - 1) this.tri(at(i + 1, j), at(i + 1, j + 1), at(i, j + 1), col, mid);
      }
      return this;
    }
    torus(y, r, t, cols) {
      const n = 14, m = 6;
      for (let i = 0; i < n; i++) {
        const a = ((i + 0.5) / n) * 6.2832, mid = [Math.cos(a) * r, y, Math.sin(a) * r];
        const at = (i, j) => {
          const a = (i / n) * 6.2832, b = (j / m) * 6.2832, q = r + Math.cos(b) * t;
          return [Math.cos(a) * q, y + Math.sin(b) * t, Math.sin(a) * q];
        };
        for (let j = 0; j < m; j++) this.quad(at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1), cols[(i >> 1) % 2], mid);
      }
      return this;
    }
    shade(rx, rz) { // fake shadow: a flat bluish disc on the snow
      const c = rgb(0xa9bfdc);
      for (let i = 0; i < 10; i++) {
        const a = i * 0.62832, b = a + 0.62832;
        this.tri([0, 0.04, 0], [Math.cos(a) * rx, 0.04, Math.sin(a) * rz], [Math.cos(b) * rx, 0.04, Math.sin(b) * rz], c);
      }
      return this;
    }
  }

  const SNOW = rgb(0xf4f8ff), BARK = rgb(0x5b3d2e), COAL = rgb(0x20242e), CARROT = rgb(0xff8a2a);

  function tree(green, tint) {
    const m = new Mesh().shade(1.5, 1.2), g = rgb(green), g2 = rgb(tint);
    m.cone(0, 0, 0, 0.24, 0.9, 0.18, 6, BARK);
    m.cone(0, 0.7, 0, 1.35, 2.3, 0.35, 7, g).cone(0, 1.75, 0, 1.08, 3.2, 0.25, 7, g2, 0.4).cone(0, 2.75, 0, 0.78, 4.2, 0, 7, g, 0.8);
    m.cone(0, 1.62, 0, 0.82, 2.36, 0.4, 7, SNOW).cone(0, 2.62, 0, 0.62, 3.26, 0.3, 7, SNOW, 0.4).cone(0, 3.55, 0, 0.42, 4.28, 0, 7, SNOW, 0.8);
    return m;
  }
  function snowman() {
    const m = new Mesh().shade(1, 0.85), red = rgb(0xd8344a);
    m.ball(0, 0.55, 0, 0.72, 0.65, 0.72, SNOW, 8).ball(0, 1.38, 0, 0.5, 0.48, 0.5, SNOW, 8).ball(0, 2.02, 0, 0.36, 0.35, 0.36, SNOW, 8);
    m.cone(0, 1.68, 0, 0.42, 1.82, 0.38, 8, red).box(0.2, 1.45, 0.45, 0.14, 0.5, 0.08, red);
    m.box(-0.13, 2.1, 0.33, 0.07, 0.07, 0.07, COAL).box(0.13, 2.1, 0.33, 0.07, 0.07, 0.07, COAL).box(0, 1.99, 0.47, 0.08, 0.08, 0.34, CARROT);
    m.box(0, 1.42, 0.5, 0.08, 0.08, 0.08, COAL).box(0, 1.2, 0.5, 0.08, 0.08, 0.08, COAL);
    m.cone(0, 2.28, 0, 0.5, 2.34, 0.5, 8, COAL).cone(0, 2.34, 0, 0.3, 2.72, 0.28, 8, COAL);
    m.box(-0.75, 1.55, 0, 0.7, 0.06, 0.06, BARK).box(0.75, 1.55, 0, 0.7, 0.06, 0.06, BARK);
    return m;
  }
  function rock() {
    const m = new Mesh().shade(1.35, 1.1), a = rgb(0x6f7b8f);
    m.ball(0, 0.35, 0, 1, 0.75, 0.9, a, 7, 0.14).ball(0.05, 0.62, 0, 0.8, 0.5, 0.7, SNOW, 7, 0.12).ball(0.75, 0.15, 0.3, 0.4, 0.35, 0.4, a, 6, 0.1);
    return m;
  }
  function log(hw) {
    const m = new Mesh(), n = 8, wood = rgb(0x8a5a3a), end = rgb(0xe0b98a);
    const at = (i, x) => [x, 0.32 + Math.sin((i / n) * 6.2832) * 0.32, Math.cos((i / n) * 6.2832) * 0.32];
    m.quad([-hw, 0.04, -0.7], [hw, 0.04, -0.7], [hw, 0.04, 0.6], [-hw, 0.04, 0.6], rgb(0xa9bfdc));
    for (let i = 0; i < n; i++) {
      m.quad(at(i, -hw), at(i, hw), at(i + 1, hw), at(i + 1, -hw), wood, [0, 0.32, 0]);
      for (const x of [-hw, hw]) m.tri(at(i, x), at(i + 1, x), [x, 0.32, 0], end, [0, 0.32, 0]);
    }
    for (let x = -hw + 0.6; x < hw - 0.4; x += 1.5) m.box(x, 0.64, 0, 0.9, 0.1, 0.36, SNOW);
    if (hw > 4) for (const x of [-hw + 0.3, 0, hw - 0.3]) m.box(x, 0.5, 0.05, 0.22, 1, 0.22, CARROT); // marks "jump this one"
    return m;
  }
  function ramp() {
    const m = new Mesh(), ice = rgb(0x7fd4f5), side = rgb(0x4aa8d8), w = 1.3;
    const a = [-w, 0, 1.2], b = [w, 0, 1.2], c = [w, 0.75, -1.2], d = [-w, 0.75, -1.2], e = [w, 0, -1.2], f = [-w, 0, -1.2], mid = [0, 0.2, -0.4];
    m.quad(a, b, c, d, ice, mid).quad(c, d, f, e, side, mid).tri(b, c, e, side, mid).tri(a, d, f, side, mid);
    for (const z of [0.5, -0.4]) { // arrows
      const y = (z) => 0.40 - z * 0.3125;
      m.tri([-0.6, y(z), z], [0.6, y(z), z], [0, y(z - 0.6), z - 0.6], rgb(0xffffff));
    }
    return m;
  }
  function gift(color, ribbon) {
    const c = rgb(color), r = rgb(ribbon), m = new Mesh();
    m.box(0, 0.55, 0, 0.7, 0.6, 0.7, c).box(0, 0.9, 0, 0.8, 0.16, 0.8, c).box(0, 0.64, 0, 0.17, 0.72, 0.84, r).box(0, 0.64, 0, 0.84, 0.72, 0.17, r);
    m.box(-0.17, 1.07, 0, 0.26, 0.17, 0.12, r).box(0.17, 1.07, 0, 0.26, 0.17, 0.12, r);
    return m;
  }
  function cabin() {
    const m = new Mesh(), w = rgb(0x8c5636), d = rgb(0x6d412a), glow = [2.6, 2, 0.9], A = [];
    m.box(0, 1.2, 0, 4, 2.6, 3.4, w).box(0, 0.9, 1.72, 0.9, 1.7, 0.1, d);
    for (const x of [-1.25, 1.25]) m.box(x, 1.4, 1.72, 0.8, 0.8, 0.1, glow);
    for (const z of [-2.1, 2.1]) A.push([[-2.6, 2.3, z], [2.6, 2.3, z], [0, 4.4, z]]);
    m.tri(...A[0], w, [0, 3, 0]).tri(...A[1], w, [0, 3, 0]);
    m.quad(A[0][0], A[0][2], A[1][2], A[1][0], SNOW, [0, 2.4, 0]).quad(A[0][1], A[0][2], A[1][2], A[1][1], SNOW, [0, 2.4, 0]);
    m.box(1.3, 4, -0.6, 0.6, 1.5, 0.6, rgb(0x7a7f8c));
    return m;
  }

  const SLEDS = [
    { name: "Old Faithful", cost: 0, make: () => plank(0xc98545, 0xd8344a) },
    { name: "Donut", cost: 40, make: () => new Mesh().torus(0.3, 0.68, 0.3, [rgb(0xff7fb0), rgb(0xfff1d6)]) },
    { name: "Blue Streak", cost: 100, make: () => plank(0x2f7de0, 0xffd23f) },
    { name: "Bathtub", cost: 200, make: tub },
    { name: "Rocket", cost: 350, make: rocket },
    { name: "Solid Gold", cost: 600, make: () => plank(0xffc72e, 0xfff0a8) },
  ];
  function plank(wood, metal) {
    const m = new Mesh(), w = rgb(wood), k = rgb(metal);
    for (const x of [-0.42, -0.14, 0.14, 0.42]) m.box(x, 0.36, 0, 0.24, 0.08, 1.8, w);
    for (const x of [-0.45, 0.45]) {
      m.box(x, 0.07, 0.05, 0.09, 0.1, 1.9, k).box(x, 0.25, -1.05, 0.09, 0.1, 0.5, k, 0.85);
      for (const z of [-0.6, 0.6]) m.box(x, 0.2, z, 0.08, 0.28, 0.1, k);
    }
    return m.box(0, 0.46, -1.15, 1, 0.09, 0.09, k);
  }
  function tub() {
    const m = new Mesh(), w = rgb(0xf7fbff), g = rgb(0xffc72e);
    m.box(0, 0.2, 0, 1, 0.14, 1.7, w).box(-0.52, 0.42, 0, 0.12, 0.5, 1.8, w).box(0.52, 0.42, 0, 0.12, 0.5, 1.8, w);
    m.box(0, 0.42, -0.9, 1.1, 0.5, 0.12, w).box(0, 0.42, 0.9, 1.1, 0.5, 0.12, w).box(0, 0.8, -0.92, 0.12, 0.3, 0.12, g).box(0, 0.93, -0.8, 0.12, 0.1, 0.34, g);
    for (const x of [-0.4, 0.4]) for (const z of [-0.7, 0.7]) m.box(x, 0.07, z, 0.14, 0.14, 0.14, g);
    return m;
  }
  function rocket() {
    const m = new Mesh(), r = rgb(0xe8394d), s = rgb(0xdfe6f0), at = (i, z, q) => {
      const a = (i / 8) * 6.2832;
      return [Math.cos(a) * q, 0.38 + Math.sin(a) * q * 0.75, z];
    };
    const rings = [[-1.5, 0.02, r], [-0.95, 0.34, s], [0.7, 0.42, s], [0.95, 0.3, r], [1.15, 0.36, r]];
    for (let j = 1; j < rings.length; j++) for (let i = 0; i < 8; i++) {
      const [z0, q0] = rings[j - 1], [z1, q1, c] = rings[j];
      m.quad(at(i, z0, q0), at(i + 1, z0, q0), at(i + 1, z1, q1), at(i, z1, q1), j === 1 ? r : c, [0, 0.38, (z0 + z1) / 2]);
    }
    for (const x of [-0.55, 0.55]) m.box(x, 0.3, 0.75, 0.4, 0.08, 0.6, r);
    return m.box(0, 0.8, 0.9, 0.08, 0.5, 0.5, r);
  }
  function penguin() { // faces -z, seen from behind
    const m = new Mesh(), navy = rgb(0x27314d), belly = rgb(0xffffff), scarf = rgb(0xff5a36);
    m.ball(0, 0.92, 0.12, 0.42, 0.52, 0.4, navy, 8).ball(0, 0.9, -0.05, 0.33, 0.42, 0.3, belly, 8).ball(0, 1.55, 0.05, 0.34, 0.32, 0.33, navy, 8);
    m.box(0, 1.5, -0.34, 0.16, 0.1, 0.24, CARROT).box(-0.12, 1.62, -0.27, 0.08, 0.09, 0.06, belly).box(0.12, 1.62, -0.27, 0.08, 0.09, 0.06, belly);
    m.box(-0.47, 0.95, -0.12, 0.1, 0.16, 0.55, navy, 0.4).box(0.47, 0.95, -0.12, 0.1, 0.16, 0.55, navy, 0.4);
    m.box(-0.2, 0.5, -0.5, 0.2, 0.12, 0.34, CARROT).box(0.2, 0.5, -0.5, 0.2, 0.12, 0.34, CARROT);
    m.cone(0, 1.25, 0.05, 0.4, 1.38, 0.36, 8, scarf).box(0.14, 1.28, 0.55, 0.16, 0.09, 0.55, scarf, -0.15);
    m.cone(0, 1.72, 0.05, 0.35, 1.84, 0.34, 8, belly).cone(0, 1.84, 0.05, 0.32, 2.12, 0, 8, scarf).ball(0, 2.14, 0.05, 0.1, 0.1, 0.1, belly, 6);
    return m;
  }

  // ---- hills: repeats every TILE metres --------------------------------------
  const TILE = 120, TAU = Math.PI * 2;
  function height(x, z) { // z = distance along the run
    const b = Math.max(0, Math.abs(x) - 9.2), a = (z / TILE) * TAU, s = x > 0 ? 1.7 : 0;
    return Math.pow(b, 1.12) * 0.3 + Math.min(b / 7, 1) * (Math.sin(a * 3 + s + x * 0.2) * 1.1 + Math.sin(a * 7 + x * 0.5) * 0.55 + 0.6);
  }
  function hills() {
    const m = new Mesh(), xs = [-62, -50, -40, -32, -26, -21, -17, -14, -11.5, -9.2, -5, 0, 5, 9.2, 11.5, 14, 17, 21, 26, 32, 40, 50, 62], step = 5;
    for (let z = 0; z < TILE; z += step) for (let i = 1; i < xs.length; i++) {
      const p = (x, z) => [x, height(x, z), -z], flat = Math.abs(xs[i] + xs[i - 1]) < 18.3;
      const k = 0.965 + 0.035 * Math.sin(i * 7.3 + z * 1.7), band = (z / step) % 4 < 2 ? 1 : 0.955, c = flat ? [0.93 * band, 0.965 * band, 1] : [0.93 * k, 0.965 * k, 1];
      m.tri(p(xs[i - 1], z), p(xs[i], z), p(xs[i], z + step), c).tri(p(xs[i - 1], z), p(xs[i], z + step), p(xs[i - 1], z + step), c);
    }
    // Little drifts on the run itself: without them the speed is hard to feel.
    const q = root.Sim.random(11);
    for (let i = 0; i < 70; i++) {
      const x = (q() * 2 - 1) * 8.6, z = q() * TILE, w = 0.3 + q() * 0.7, l = 0.5 + q() * 1.4;
      m.tri([x - w, 0.03, -z], [x + w, 0.03, -z], [x, 0.03, -z - l], [0.8, 0.88, 0.98]);
      m.tri([x - w, 0.03, -z], [x + w, 0.03, -z], [x, 0.1, -z + 0.25], [1, 1, 1]);
    }
    return m;
  }
  function peaks() {
    const m = new Mesh();
    for (let i = 0; i < 26; i++) {
      const x = (i - 12.5) * 17, h = 8 + 17 * Math.abs(Math.sin(i * 2.4)) + Math.abs(i - 12.5) * 0.7, z = -190 - 12 * Math.sin(i * 1.3);
      const L = [x - 44, -30, z], R = [x + 40, -30, z], F = [x + 7, -30, z + 16], T = [x, h, z], c = rgb(0x7d93bd), d = rgb(0x6079a8);
      m.tri(L, F, T, d, [x, 0, z - 9]).tri(F, R, T, c, [x, 0, z - 9]);
      const q = (a, t) => [T[0] + (a[0] - T[0]) * t, T[1] + (a[1] - T[1]) * t, T[2] + (a[2] - T[2]) * t + 0.4];
      m.tri(q(L, 0.2), q(F, 0.27), q(T, 0), SNOW, [x, 0, z - 9]).tri(q(F, 0.27), q(R, 0.2), q(T, 0), SNOW, [x, 0, z - 9]);
    }
    return m;
  }

  // ---- small matrix helpers (column-major) -----------------------------------
  function mul(a, b, o) {
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
      o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
    return o;
  }
  function place(o, x, y, z, yaw, pitch, roll, s) {
    const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch), cr = Math.cos(roll), sr = Math.sin(roll);
    o[0] = (cy * cr + sy * sp * sr) * s; o[1] = cp * sr * s; o[2] = (cy * sp * sr - sy * cr) * s; o[3] = 0;
    o[4] = (sy * sp * cr - cy * sr) * s; o[5] = cp * cr * s; o[6] = (sy * sr + cy * sp * cr) * s; o[7] = 0;
    o[8] = sy * cp * s; o[9] = -sp * s; o[10] = cy * cp * s; o[11] = 0;
    o[12] = x; o[13] = y; o[14] = z; o[15] = 1;
    return o;
  }

  // Sky moods, blended as you travel.
  const MOODS = [
    { top: 0x3f8fe0, low: 0xd3ebfa, sun: 0xfff6e0, amb: 0x9db8dc, star: 0 },
    { top: 0x5a4fa0, low: 0xffb98a, sun: 0xffc48a, amb: 0x8f86b8, star: 0 },
    { top: 0x0c1437, low: 0x35508a, sun: 0x9fc0ff, amb: 0x55699c, star: 1 },
    { top: 0x4a78c8, low: 0xffd2d6, sun: 0xffe0d0, amb: 0x94a2cc, star: 0 },
  ].map((m) => ({ top: rgb(m.top), low: rgb(m.low), sun: rgb(m.sun), amb: rgb(m.amb), star: m.star }));
  const MOOD_LENGTH = 700;
  function mood(d) {
    const p = d / MOOD_LENGTH, i = Math.floor(p), t = Math.max(0, Math.min(1, (p - i - 0.7) / 0.3));
    const a = MOODS[i % 4], b = MOODS[(i + 1) % 4], mix = (x, y) => x.map((v, k) => v + (y[k] - v) * t);
    return { top: mix(a.top, b.top), low: mix(a.low, b.low), sun: mix(a.sun, b.sun), amb: mix(a.amb, b.amb), star: a.star + (b.star - a.star) * t };
  }

  const SHADE_VS = `
attribute vec3 aP,aN,aC; uniform mat4 uVP,uM; uniform vec3 uSun,uAmb,uDir; uniform vec4 uBend; uniform float uFog;
varying vec3 vC; varying float vF;
void main(){ vec4 p=uM*vec4(aP,1.); vec3 n=normalize(mat3(uM[0].xyz,uM[1].xyz,uM[2].xyz)*aN);
 float d=max(-p.z,0.); vF=mix(clamp((d-45.)/120.,0.,1.),uFog,uBend.w); vF*=mix(vF,1.,uBend.w);
 p.x+=uBend.x*d*d; p.y-=uBend.y*d*d;
 vC=aC*(uAmb*(.72+.28*n.y)+uSun*max(dot(n,uDir),0.)*.5); gl_Position=uVP*p; }`;
  const SHADE_FS = `precision mediump float; varying vec3 vC; varying float vF; uniform vec3 uLow;
void main(){ gl_FragColor=vec4(mix(min(vC,1.),uLow,vF),1.); }`;
  const SKY_VS = `attribute vec2 aP; varying vec2 vP; void main(){ vP=aP; gl_Position=vec4(aP,.9999,1.); }`;
  const SKY_FS = `precision mediump float; varying vec2 vP; uniform vec3 uTop,uLow,uSun; uniform vec3 uK; // aspect, stars, time
float h(vec2 p){ return fract(sin(dot(p,vec2(41.3,289.1)))*4375.5); }
void main(){ float y=clamp((vP.y-.12)/.88,0.,1.); vec3 c=mix(uLow,uTop,pow(y,.7));
 vec2 q=vec2(vP.x*uK.x,vP.y); float s=length(q-vec2(.62,.66)); c=mix(c,uSun,smoothstep(.085,.075,s)); c+=uSun*.16*exp(-s*5.);
 if(uK.y>0.){ vec2 g=floor(q*46.); c+=uK.y*step(.985,h(g))*smoothstep(.35,.0,length(fract(q*46.)-.5))*y;
  float w=.52+.09*sin(q.x*2.6+uK.z*.25)+.04*sin(q.x*6.+uK.z*.4); float a=smoothstep(w,w+.04,vP.y)*smoothstep(w+.42,w+.04,vP.y);
  c+=uK.y*a*(.5+.2*sin(q.x*24.+uK.z))*mix(vec3(.1,.7,.5),vec3(.4,.3,.8),clamp((vP.y-w)*2.6,0.,1.)); }
 gl_FragColor=vec4(c,1.); }`;
  const DOT_VS = `attribute vec4 aP; uniform mat4 uVP; uniform vec4 uMove; uniform vec4 uBend; uniform float uPx,uWrap; varying float vA;
void main(){ vec3 p=aP.xyz; if(uWrap>.5){ p=mod(aP.xyz+uMove.xyz,vec3(44.,22.,60.))-vec3(22.,2.,56.); }
 float d=max(-p.z,0.); p.x+=uBend.x*d*d; p.y-=uBend.y*d*d; gl_Position=uVP*vec4(p,1.);
 gl_PointSize=clamp(aP.w*uPx/gl_Position.w,1.,uPx*.05); vA=uWrap>.5?.8:.95; }`;
  const DOT_FS = `precision mediump float; varying float vA; uniform vec3 uTint; void main(){ vec2 q=gl_PointCoord-.5; if(dot(q,q)>.25) discard; gl_FragColor=vec4(uTint,vA); }`;

  class Renderer {
    constructor(canvas) {
      const opt = { alpha: false, antialias: true, powerPreference: "high-performance", stencil: false };
      const gl = canvas.getContext("webgl", opt) || canvas.getContext("experimental-webgl", opt);
      if (!gl) throw new Error("WebGL is not available");
      this.gl = gl; this.canvas = canvas; this.scale = 1; this.draws = 0;
      this.M = new Float32Array(16); this.VP = new Float32Array(16); this.P = new Float32Array(16); this.W = new Float32Array(16);
      this.bits = []; this.trail = [];
      this.setup();
    }
    setup() {
      const gl = this.gl, prog = (vs, fs) => {
        const p = gl.createProgram();
        for (const [t, s] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
          const o = gl.createShader(t);
          gl.shaderSource(o, s); gl.compileShader(o);
          if (!gl.getShaderParameter(o, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(o));
          gl.attachShader(p, o);
        }
        gl.linkProgram(p);
        const r = { p, a: {}, u: {} };
        for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_ATTRIBUTES); i++) { const n = gl.getActiveAttrib(p, i).name; r.a[n] = gl.getAttribLocation(p, n); }
        for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) { const n = gl.getActiveUniform(p, i).name; r.u[n] = gl.getUniformLocation(p, n); }
        return r;
      };
      this.shade = prog(SHADE_VS, SHADE_FS); this.sky = prog(SKY_VS, SKY_FS); this.dot = prog(DOT_VS, DOT_FS);
      const up = (m) => {
        const b = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(m.v), gl.STATIC_DRAW);
        return { b, n: m.v.length / 9 };
      };
      this.m = {
        trees: [up(tree(0x1f7a5c, 0x2a8f6a)), up(tree(0x2c6e7a, 0x37848c))], rock: up(rock()), snowman: up(snowman()),
        log: up(log(1.7)), fullLog: up(log(8.6)), ramp: up(ramp()), cabin: up(cabin()), hills: up(hills()), peaks: up(peaks()),
        gifts: [up(gift(0xe8394d, 0xffe27a)), up(gift(0x2f9e6e, 0xffffff)), up(gift(0x3f6fe0, 0xffb3d1))],
        penguin: up(penguin()), shadow: up(new Mesh().shade(0.75, 1.15)), sleds: SLEDS.map((s) => up(s.make())),
      };
      this.quad = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quad); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      const flakes = new Float32Array(260 * 4), r = root.Sim.random(5);
      for (let i = 0; i < 260; i++) flakes.set([r() * 44, r() * 22, r() * 60, 0.05 + r() * 0.07], i * 4);
      this.flakes = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.flakes); gl.bufferData(gl.ARRAY_BUFFER, flakes, gl.STATIC_DRAW);
      this.bitData = new Float32Array(200 * 4); this.bitBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.bitBuf); gl.bufferData(gl.ARRAY_BUFFER, this.bitData, gl.DYNAMIC_DRAW);
      this.trailData = new Float32Array(48 * 12 * 9); this.trailBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.trailBuf); gl.bufferData(gl.ARRAY_BUFFER, this.trailData, gl.DYNAMIC_DRAW);
      gl.enable(gl.DEPTH_TEST);
    }
    resize() {
      const k = Math.min(root.devicePixelRatio || 1, 1.5) * this.scale;
      const w = Math.max(2, Math.round(this.canvas.clientWidth * k)), h = Math.max(2, Math.round(this.canvas.clientHeight * k));
      if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
      this.gl.viewport(0, 0, w, h);
    }
    // Snow spray and bursts. Positions are absolute (z = distance).
    burst(n, x, y, z, vx, vy, vz, spread, size) {
      for (let i = 0; i < n && this.bits.length < 200; i++) {
        const q = () => (Math.random() * 2 - 1) * spread;
        this.bits.push({ x: x + q() * 0.08, y: y + 0.05, z: z + q() * 0.08, vx: vx + q(), vy: vy + Math.abs(q()), vz: vz + q(), t: 0.45 + Math.random() * 0.4, s: size * (0.6 + Math.random() * 0.8) });
      }
    }
    use(mesh) {
      const gl = this.gl, a = this.shade.a;
      if (this.bound === mesh) return;
      this.bound = mesh;
      gl.bindBuffer(gl.ARRAY_BUFFER, mesh.b);
      gl.vertexAttribPointer(a.aP, 3, gl.FLOAT, false, 36, 0);
      gl.vertexAttribPointer(a.aN, 3, gl.FLOAT, false, 36, 12);
      gl.vertexAttribPointer(a.aC, 3, gl.FLOAT, false, 36, 24);
    }
    draw(mesh, x, y, z, yaw, pitch, roll, s) {
      const gl = this.gl;
      this.use(mesh);
      gl.uniformMatrix4fv(this.shade.u.uM, false, place(this.M, x, y, z, yaw || 0, pitch || 0, roll || 0, s || 1));
      gl.drawArrays(gl.TRIANGLES, 0, mesh.n);
      this.draws++;
    }
    // v: { game, time, dt, sled, lean, pitch, crash (seconds or 0), menu, calm }
    frame(v) {
      const gl = this.gl, g = v.game, S = this.shade, D = this.dot, m = mood(g.dist), T = v.time;
      if (gl.isContextLost()) return;
      this.resize(); this.draws = 0; this.bound = null;
      const aspect = this.canvas.width / this.canvas.height;

      // camera
      const c = v.crash, shake = c && !v.calm ? Math.max(0, 0.5 - c) * 0.5 : 0;
      const tall = Math.max(0, Math.min(1, (1.1 - aspect) / 0.6)); // upright phones: sit further back to see the sides
      let ex = g.x * (0.78 + tall * 0.1) + Math.sin(T * 71) * shake, ey = 3.5 + tall * 1.5 + g.y * 0.35 + Math.sin(T * 93) * shake, ez = 6.6 + tall * 3;
      let tx = g.x * 0.9, ty = 1.1 + g.y * 0.3, tz = -8;
      if (v.menu) { ex = 3.1 + Math.sin(T * 0.3) * 0.5; ey = 1.9; ez = -4.6; tx = aspect > 1.9 ? 2.5 : aspect > 1 ? 1.5 : 0; ty = aspect > 1 ? 1 : 0.1; tz = 0; }
      const roll = v.calm || v.menu ? 0 : -g.vx * 0.006;
      const fov = (1.02 + tall * 0.33) + (v.calm ? 0 : (g.speed - 17) * 0.006), f = 1 / Math.tan(fov / 2), near = 0.3, far = 260;
      this.P.fill(0);
      this.P[0] = f / aspect; this.P[5] = f; this.P[10] = (far + near) / (near - far); this.P[11] = -1; this.P[14] = 2 * far * near / (near - far);
      const F = [ex - tx, ey - ty, ez - tz], fl = Math.hypot(...F); F.forEach((q, i) => F[i] = q / fl);
      const ux = Math.sin(roll), uy = Math.cos(roll);
      let R = [uy * F[2], -ux * F[2], ux * F[1] - uy * F[0]]; const rl = Math.hypot(...R); R = R.map((q) => q / rl);
      const U = [F[1] * R[2] - F[2] * R[1], F[2] * R[0] - F[0] * R[2], F[0] * R[1] - F[1] * R[0]], W = this.W;
      for (let i = 0; i < 3; i++) { W[i * 4] = R[i]; W[i * 4 + 1] = U[i]; W[i * 4 + 2] = F[i]; W[i * 4 + 3] = 0; }
      W[12] = -(R[0] * ex + R[1] * ey + R[2] * ez); W[13] = -(U[0] * ex + U[1] * ey + U[2] * ez); W[14] = -(F[0] * ex + F[1] * ey + F[2] * ez); W[15] = 1;
      mul(this.P, W, this.VP);
      const bend = Math.sin(g.dist / 210) * 0.0011, drop = 0.00125;

      // sky
      gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND);
      gl.useProgram(this.sky.p);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quad); this.attribs(1);
      gl.vertexAttribPointer(this.sky.a.aP, 2, gl.FLOAT, false, 0, 0);
      gl.uniform3fv(this.sky.u.uTop, m.top); gl.uniform3fv(this.sky.u.uLow, m.low); gl.uniform3fv(this.sky.u.uSun, m.sun);
      gl.uniform3f(this.sky.u.uK, aspect, m.star, T);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // solid things
      gl.enable(gl.DEPTH_TEST); gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.useProgram(S.p); this.attribs(3);
      gl.uniformMatrix4fv(S.u.uVP, false, this.VP);
      gl.uniform3fv(S.u.uSun, m.sun); gl.uniform3fv(S.u.uAmb, m.amb); gl.uniform3fv(S.u.uLow, m.low);
      gl.uniform3f(S.u.uDir, 0.45, 0.74, 0.5);
      gl.uniform1f(S.u.uFog, 0.45); gl.uniform4f(S.u.uBend, 0, 0, 0, 1);
      this.draw(this.m.peaks, g.x * 0.5 - bend * 9000, 0, 0);
      gl.uniform4f(S.u.uBend, bend, drop, 0, 0);

      const M = this.m, d = g.dist;
      for (let k = Math.floor((d - 20) / TILE); k * TILE < d + 170; k++) this.draw(M.hills, 0, 0, d - k * TILE);

      for (let k = Math.floor((d - 8) / 4.5); k * 4.5 < d + 150; k++) { // scenery beside the run
        const h = (n) => { const q = Math.sin(k * 127.1 + n * 311.7) * 43758.5453; return q - Math.floor(q); };
        const side = k & 1 ? 1 : -1, z = k * 4.5;
        if (k % 41 === 7) { const x = side * 15; this.draw(M.cabin, x, height(x, z) - 0.5, d - z, -side * 0.9); continue; }
        const x = side * (11.3 + h(1) * h(1) * 19), y = height(x, z) - 0.25;
        if (h(2) < 0.86) this.draw(M.trees[h(3) < 0.6 ? 0 : 1], x, y, d - z, h(4) * 6, 0, 0, 0.9 + h(5) * 0.9);
        else this.draw(M.rock, x, y, d - z, h(4) * 6, 0, 0, 1 + h(5));
      }
      for (const o of g.objects) {
        const z = d - o.z;
        if (z < -160 || z > 7 || o.taken) continue;
        if (o.kind === "tree") this.draw(M.trees[o.turn < 3 ? 0 : 1], o.x, 0, z, o.turn, 0, 0, o.size);
        else if (o.kind === "rock") this.draw(M.rock, o.x, 0, z, o.turn, 0, 0, o.size);
        else if (o.kind === "snowman") this.draw(M.snowman, o.x, 0, z, Math.sin(o.turn) * 0.5, 0, 0, o.size);
        else if (o.kind === "log") this.draw(o.full ? M.fullLog : M.log, o.x, 0, z);
        else if (o.kind === "ramp") this.draw(M.ramp, o.x, 0, z);
        else this.draw(M.gifts[Math.floor(o.z) % 3], o.x, o.y + 0.12 + Math.sin(T * 4 + o.z) * 0.1, z, T * 2 + o.z);
      }
      this.drawTrail(g, v);

      // rider
      this.draw(M.shadow, g.x, 0, 0, 0, 0, 0, 1 / (1 + g.y * 0.25));
      const yaw = -g.vx * 0.045, sled = M.sleds[v.sled] || M.sleds[0];
      if (c) {
        const t = Math.min(c, 1.1), up = Math.max(0, 5.5 * t - 9 * t * t), side = g.x > 0 ? -1 : 1;
        this.draw(sled, g.x + side * t * 1.1, g.y * Math.max(0, 1 - t * 2) + up * 0.6, t * 1.4, t * 4 * side, 0, t * 2.4 * side);
        this.draw(M.penguin, g.x - side * t * 0.9, up + Math.max(0, g.y * (1 - t * 2)) - 0.25 * t, t * 0.6, t * 2, -t * 5.71, 0);
      } else {
        const bob = v.menu ? Math.sin(T * 2) * 0.02 : g.grounded ? Math.sin(d * 1.3) * 0.025 : 0;
        this.draw(sled, g.x, g.y + bob, 0, yaw, v.pitch, v.lean);
        this.draw(M.penguin, g.x, g.y + bob - 0.04, 0.12, yaw * 1.4, v.pitch, v.lean * 1.5);
      }

      // snow in the air
      const bits = this.bits, data = this.bitData;
      let n = 0;
      for (let i = bits.length - 1; i >= 0; i--) {
        const b = bits[i];
        b.t -= v.dt; b.vy -= 13 * v.dt; b.x += b.vx * v.dt; b.y += b.vy * v.dt; b.z += b.vz * v.dt;
        if (b.t <= 0 || b.y < 0) { bits[i] = bits[bits.length - 1]; bits.pop(); continue; }
        data[n * 4] = b.x; data[n * 4 + 1] = b.y; data[n * 4 + 2] = d - b.z; data[n * 4 + 3] = b.s; n++;
      }
      gl.useProgram(D.p); this.attribs(1);
      gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false);
      gl.uniformMatrix4fv(D.u.uVP, false, this.VP); gl.uniform4f(D.u.uBend, bend, drop, 0, 0);
      gl.uniform1f(D.u.uPx, this.canvas.height); gl.uniform3f(D.u.uTint, 1, 1, 1);
      gl.uniform1f(D.u.uWrap, 1);
      gl.uniform4f(D.u.uMove, (T * 0.8) % 44, 22 - (T * 2.4) % 22, d % 60, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.flakes); gl.vertexAttribPointer(D.a.aP, 4, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.POINTS, 0, 260);
      if (n) {
        gl.uniform1f(D.u.uWrap, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.bitBuf); gl.bufferSubData(gl.ARRAY_BUFFER, 0, data);
        gl.vertexAttribPointer(D.a.aP, 4, gl.FLOAT, false, 0, 0); gl.drawArrays(gl.POINTS, 0, n);
      }
      gl.depthMask(true);
    }
    attribs(n) { for (let i = 0; i < 3; i++) i < n ? this.gl.enableVertexAttribArray(i) : this.gl.disableVertexAttribArray(i); }
    drawTrail(g, v) { // two runner lines pressed into the snow
      const t = this.trail, gl = this.gl, last = t[t.length - 1];
      if (last && last.z > g.dist) t.length = 0;
      if (!v.menu && !v.crash && (!last || g.dist - last.z > 0.45)) { t.push({ x: g.x, z: g.dist, on: g.y < 0.05 }); if (t.length > 47) t.shift(); }
      const a = this.trailData, pts = v.menu || v.crash ? t : t.concat({ x: g.x, z: g.dist, on: g.y < 0.05 });
      let n = 0;
      const put = (x, z) => { a.set([x, 0.05, g.dist - z, 0, 1, 0, 0.72, 0.81, 0.94], n * 9); n++; };
      for (let i = 1; i < pts.length && i < 48; i++) {
        const p = pts[i - 1], q = pts[i];
        if (!p.on || !q.on) continue;
        for (const o of [-0.45, 0.45]) {
          put(p.x + o - 0.07, p.z); put(p.x + o + 0.07, p.z); put(q.x + o + 0.07, q.z);
          put(p.x + o - 0.07, p.z); put(q.x + o + 0.07, q.z); put(q.x + o - 0.07, q.z);
        }
      }
      if (!n) return;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.trailBuf); gl.bufferSubData(gl.ARRAY_BUFFER, 0, a);
      this.bound = null;
      this.draw({ b: this.trailBuf, n }, 0, 0, 0);
    }
  }
  root.Render = { Renderer, SLEDS };
})(globalThis);
