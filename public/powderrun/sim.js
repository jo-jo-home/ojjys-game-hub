// Powder Run rules. Distance runs along +z; x is left/right; y is height.
(function (root) {
  "use strict";
  const HALF = 8, RIDER = 0.4, GRAVITY = 26, JUMP = 9, RAMP_JUMP = 12, STEER = 11;
  const KINDS = {
    tree: { r: 0.55, h: 4 },
    rock: { r: 0.95, h: 1.05 },
    snowman: { r: 0.7, h: 2 },
    log: { r: 0.35, h: 0.6 }, // hw (half width) is set per log
  };

  function random(seed) { // mulberry32
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const speedAt = (d) => 17 + 25 * (1 - Math.exp(-d / 1400));

  class Game {
    constructor(seed) {
      this.rng = random(seed);
      this.x = 0; this.vx = 0; this.y = 0; this.vy = 0;
      this.dist = 0; this.speed = speedAt(0);
      this.alive = true; this.gifts = 0; this.bonus = 0;
      this.jumpWait = 0;
      this.objects = [];
      this.events = [];
      this.path = [{ z: 0, x: 0 }]; // a line through the level that is always survivable
      this.nextRow = 45;
      this.airUntil = 0; // no second log or ramp before this distance
      this.fill();
    }
    get score() { return Math.floor(this.dist) + this.bonus; }
    get grounded() { return this.y <= 0 && this.vy <= 0; }

    pathAt(z) {
      const p = this.path;
      for (let i = 1; i < p.length; i++) {
        if (p[i].z >= z) {
          const t = clamp((z - p[i - 1].z) / (p[i].z - p[i - 1].z), 0, 1);
          return p[i - 1].x + (p[i].x - p[i - 1].x) * t;
        }
      }
      return p[p.length - 1].x;
    }

    fill() {
      while (this.nextRow < this.dist + 200) this.addRow(this.nextRow);
      while (this.objects.length && this.objects[0].z < this.dist - 25) this.objects.shift();
      while (this.path.length > 2 && this.path[1].z < this.dist - 10) this.path.shift();
    }

    addRow(z) {
      const r = this.rng, speed = speedAt(z), last = this.path[this.path.length - 1];
      const hard = clamp(z / 2500, 0, 1);
      const reach = ((z - last.z) / speed) * STEER * 0.42;
      const safe = clamp(last.x + (r() * 2 - 1) * reach, -HALF + 1.2, HALF - 1.2);
      this.path.push({ z, x: safe });
      const row = [];
      const canLaunch = z > 150 && z > this.airUntil;
      const roll = r();
      let arc = 0;

      if (canLaunch && roll < 0.13) {
        row.push({ kind: "log", x: 0, z, hw: HALF + 0.6, full: true });
        this.airUntil = z + speed * 1.7;
        arc = 1.5;
      } else {
        if (canLaunch && roll < 0.21) {
          row.push({ kind: "ramp", x: safe, z, hw: 1.3 });
          this.airUntil = z + speed * 2.2;
        }
        const count = 2 + Math.floor(r() * 2 + hard * 2.5);
        for (let i = 0, tries = 0; i < count && tries < 24; tries++) {
          const k = r();
          const kind = k < 0.5 ? "tree" : k < 0.72 ? "rock" : k < 0.88 ? "snowman" : "log";
          const o = { kind, x: (r() * 2 - 1) * (HALF - 0.3), z: z + (r() * 2 - 1) * 1.5, turn: r() * 6.28, size: 0.9 + r() * 0.25 };
          if (kind === "log") o.hw = 1.7;
          const w = o.hw || KINDS[kind].r;
          if (Math.abs(o.x - safe) < w + RIDER + 0.95) continue;
          if (row.some((q) => Math.abs(q.x - o.x) < w + (q.hw || KINDS[q.kind].r) + 0.3)) continue;
          row.push(o);
          i++;
        }
      }
      // Presents: a trail along the safe line, or an arc over a full-width log.
      if (arc) {
        for (let i = -1; i <= 1; i++) row.push({ kind: "gift", x: safe, z: z + i * speed * 0.13, y: arc - Math.abs(i) * 0.35 });
      } else if (r() < 0.42) {
        for (let i = 1; i <= 3; i++) {
          const t = i / 4, gz = last.z + (z - last.z) * t;
          row.push({ kind: "gift", x: last.x + (safe - last.x) * t, z: gz, y: 0 });
        }
      }
      this.objects.push(...row);
      this.objects.sort((a, b) => a.z - b.z);
      this.nextRow = z + Math.max(14, speed * (0.72 - 0.14 * hard));
    }

    // input: { dir: -1..1, jump: true on the press }
    step(dt, input) {
      if (!this.alive) return;
      const dir = clamp(input.dir || 0, -1, 1);
      const grip = this.grounded ? 9 : 5;
      this.vx += (dir * STEER - this.vx) * Math.min(1, grip * dt);
      this.x += this.vx * dt;
      if (Math.abs(this.x) > HALF) { this.x = Math.sign(this.x) * HALF; this.vx = 0; }

      this.jumpWait = input.jump ? 0.13 : Math.max(0, this.jumpWait - dt);
      if (this.jumpWait > 0 && this.grounded) {
        this.vy = JUMP; this.jumpWait = 0; this.events.push({ type: "jump" });
      }
      if (this.vy !== 0 || this.y > 0) {
        this.vy -= GRAVITY * dt;
        this.y += this.vy * dt;
        if (this.y <= 0) { this.y = 0; this.vy = 0; this.events.push({ type: "land" }); }
      }
      this.speed = speedAt(this.dist);
      this.dist += this.speed * dt;

      for (const o of this.objects) {
        const dz = o.z - this.dist;
        if (dz > 3) break;
        if (o.done) continue;
        const dx = Math.abs(o.x - this.x);
        if (o.kind === "gift") {
          if (dx < 1.15 && Math.abs(dz) < 0.9 && Math.abs(o.y - this.y) < 1.25) {
            o.done = o.taken = true; this.gifts++;
            this.events.push({ type: "gift", x: o.x, y: o.y });
          }
        } else if (o.kind === "ramp") {
          if (dx < o.hw && Math.abs(dz) < 0.8 && this.y < 0.5) {
            o.done = true; this.vy = RAMP_JUMP; this.y = Math.max(this.y, 0.5);
            this.events.push({ type: "ramp" });
          }
        } else {
          const k = KINDS[o.kind], wide = (o.hw || k.r) + RIDER;
          if (dx < wide && Math.abs(dz) < k.r + 0.45 && this.y < k.h) {
            this.alive = false;
            this.events.push({ type: "crash", kind: o.kind });
            return;
          }
          if (dz < -(k.r + 0.45)) {
            o.done = true;
            if (!o.full && dx < wide + 0.5) {
              this.bonus += 10; this.events.push({ type: "close" });
            }
          }
        }
      }
      this.fill();
    }
  }
  root.Sim = { Game, HALF, KINDS, speedAt, random };
})(globalThis);
