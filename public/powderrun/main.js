// Powder Run: menus, input, sound, saving and the frame loop.
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const { Game } = Sim, { Renderer, SLEDS } = Render;
  const STEP = 1 / 120, KEY = "powder-run";
  const calm = !!(window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches);

  // ---- saving (storage may be blocked inside an iframe) ----------------------
  const save = { best: 0, gifts: 0, owned: [0], sled: 0, mute: false };
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || "{}"), n = (v) => Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
    save.best = n(s.best); save.gifts = n(s.gifts); save.mute = s.mute === true;
    if (Array.isArray(s.owned)) save.owned = [...new Set([0, ...s.owned.filter((i) => SLEDS[i])])];
    if (save.owned.includes(s.sled)) save.sled = s.sled;
  } catch (_) { /* play without saving */ }
  const store = () => { try { localStorage.setItem(KEY, JSON.stringify(save)); } catch (_) { /* same */ } };

  // ---- sound -----------------------------------------------------------------
  let ac, master, wind, windTone;
  function wakeSound() {
    if (ac) { if (ac.state === "suspended") ac.resume().catch(() => {}); return; }
    const A = window.AudioContext || window.webkitAudioContext;
    if (!A) return;
    try {
      ac = new A(); master = ac.createGain(); master.gain.value = save.mute ? 0 : 0.5; master.connect(ac.destination);
      const b = ac.createBuffer(1, ac.sampleRate * 2, ac.sampleRate), d = b.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
      wakeSound.noise = b;
      const s = ac.createBufferSource(); s.buffer = b; s.loop = true;
      windTone = ac.createBiquadFilter(); windTone.type = "bandpass"; windTone.Q.value = 0.6;
      wind = ac.createGain(); wind.gain.value = 0;
      s.connect(windTone); windTone.connect(wind); wind.connect(master); s.start();
    } catch (_) { ac = null; }
  }
  function tone(type, from, to, len, vol, wait) {
    if (!ac) return;
    const t = ac.currentTime + (wait || 0), o = ac.createOscillator(), g = ac.createGain();
    o.type = type; o.frequency.setValueAtTime(from, t); o.frequency.exponentialRampToValueAtTime(to, t + len);
    g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + len);
    o.connect(g); g.connect(master); o.start(t); o.stop(t + len);
  }
  function hiss(freq, len, vol) {
    if (!ac) return;
    const t = ac.currentTime, s = ac.createBufferSource(), f = ac.createBiquadFilter(), g = ac.createGain();
    s.buffer = wakeSound.noise; f.type = "lowpass"; f.frequency.value = freq;
    g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + len);
    s.connect(f); f.connect(g); g.connect(master); s.start(t, Math.random()); s.stop(t + len);
  }

  // ---- state -----------------------------------------------------------------
  let view;
  try { view = new Renderer($("view")); } catch (e) {
    console.error(e);
    $("menu").innerHTML = "<h2>This game needs WebGL</h2><p class='hint'>Turn on graphics acceleration in the browser's settings, then reload.</p>";
    return;
  }
  let state = "menu", game = new Game(1), pick = save.sled, crashTime = 0, acc = 0, last = 0, clock = 0, lean = 0, pitch = 0, streak = 0, streakAt = 0, shown = -1;
  const keys = { left: false, right: false }, touch = { dir: 0 };
  let jump = false, touching = matchMedia("(pointer: coarse)").matches;

  function pop(text) { const p = $("pop"); p.textContent = text; p.classList.remove("go"); void p.offsetWidth; p.classList.add("go"); }
  function drawMenu() {
    const s = SLEDS[pick], own = save.owned.includes(pick);
    $("sledName").textContent = s.name;
    $("sledInfo").textContent = own ? "Ready to ride" : `Costs ${s.cost} gifts`;
    const p = $("play");
    p.textContent = own ? "Play" : save.gifts >= s.cost ? "Unlock" : `${s.cost - save.gifts} more gifts`;
    p.disabled = !own && save.gifts < s.cost;
    $("how").textContent = (touching ? "Drag to steer and flick up to jump, or use the buttons." : "Steer with ← → or A D. Jump with Space, ↑ or W.") + (save.best ? ` Best score: ${save.best}.` : " Dodge trees, jump logs, grab gifts.");
  }
  function show(next) {
    state = next;
    for (const id of ["menu", "pause", "over"]) $(id).hidden = id !== next;
    const live = next === "play";
    $("score").hidden = next === "menu"; $("stop").hidden = !live; $("touch").hidden = !(live && touching);
    $("gifts").textContent = save.gifts + (next === "play" || next === "pause" ? game.gifts : 0);
    keys.left = keys.right = jump = false;
    fingers.clear(); steerTouch();
    if (next === "menu") drawMenu();
  }
  function start() {
    wakeSound();
    game = new Game((Math.random() * 4294967296) >>> 0);
    view.trail.length = view.bits.length = 0;
    crashTime = acc = lean = pitch = streak = 0; shown = -1;
    show("play");
  }
  function finish() { // bank the run once
    if (game.banked) return;
    game.banked = true;
    save.gifts += game.gifts;
    const record = game.score > save.best;
    if (record) save.best = game.score;
    store();
    return record;
  }
  function toMenu() { finish(); game = new Game(1); view.trail.length = view.bits.length = 0; crashTime = 0; pick = save.sled; show("menu"); }
  function cycle(n) { pick = (pick + n + SLEDS.length) % SLEDS.length; if (save.owned.includes(pick)) { save.sled = pick; store(); } drawMenu(); }
  function go() {
    if (save.owned.includes(pick)) { save.sled = pick; store(); start(); return; }
    if (save.gifts < SLEDS[pick].cost) return;
    wakeSound();
    save.gifts -= SLEDS[pick].cost; save.owned.push(pick); save.sled = pick; store();
    [523, 659, 784, 1047].forEach((f, i) => tone("triangle", f, f, 0.25, 0.3, i * 0.08));
    $("gifts").textContent = save.gifts; drawMenu(); pop(`${SLEDS[pick].name} unlocked!`);
  }
  function drawMute() {
    $("mute").innerHTML = `<svg viewBox="0 0 22 22"><path fill="currentColor" d="M2 8h4l6-5v16l-6-5H2z"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="${save.mute ? "M15 8l5 6M20 8l-5 6" : "M15 8q2 3 0 6M18 5q4 6 0 12"}"/></svg>`;
    $("mute").setAttribute("aria-label", save.mute ? "Turn sound on" : "Turn sound off");
    if (master) master.gain.value = save.mute ? 0 : 0.5;
  }
  function mute() { save.mute = !save.mute; store(); wakeSound(); drawMute(); }
  const pause = () => { if (state === "play" && game.alive) show("pause"); };

  // ---- input -----------------------------------------------------------------
  const LEFT = ["ArrowLeft", "KeyA"], RIGHT = ["ArrowRight", "KeyD"], UP = ["Space", "ArrowUp", "KeyW"];
  addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const c = e.code, onButton = e.target instanceof HTMLButtonElement && (c === "Space" || c === "Enter");
    if (/^Arrow|^Space$/.test(c) && !onButton) e.preventDefault();
    if (c === "KeyM" && !e.repeat) return mute();
    if (state === "play") {
      if (LEFT.includes(c)) keys.left = true;
      else if (RIGHT.includes(c)) keys.right = true;
      else if (UP.includes(c)) { if (onButton) e.preventDefault(); if (!e.repeat) jump = true; }
      else if (c === "Escape" || c === "KeyP") pause();
      return;
    }
    if (e.repeat || onButton) return;
    const yes = c === "Space" || c === "Enter";
    if (state === "menu") { if (LEFT.includes(c)) cycle(-1); else if (RIGHT.includes(c)) cycle(1); else if (yes) go(); }
    else if (state === "pause") { if (yes || c === "Escape" || c === "KeyP") show("play"); }
    else if (state === "over") { if (yes) start(); else if (c === "Escape") toMenu(); }
  });
  addEventListener("keyup", (e) => {
    if (LEFT.includes(e.code)) keys.left = false;
    if (RIGHT.includes(e.code)) keys.right = false;
  });
  addEventListener("pointerdown", (e) => {
    if (e.pointerType === "touch" && !touching) { touching = true; if (state === "play") $("touch").hidden = false; if (state === "menu") drawMenu(); }
  });
  // Touch: each finger is a steer pad, a jump, or a drag. The pad follows the
  // thumb, so sliding from one arrow to the other works without lifting.
  const fingers = new Map(), DRAG = 42, FLICK = 34;
  function steerTouch() {
    let d = 0;
    for (const f of fingers.values()) if (f.dir) d = f.dir;
    touch.dir = d;
    $("tl").classList.toggle("on", d < -0.3); $("tr").classList.toggle("on", d > 0.3);
    $("tj").classList.toggle("on", [...fingers.values()].some((f) => f.mode === "jump"));
  }
  function padDir(x) { const r = $("tl").parentNode.getBoundingClientRect(); return x < r.left + r.width / 2 ? -1 : 1; }
  addEventListener("pointerdown", (e) => {
    if (state !== "play" || !game.alive || !(e.target instanceof Element) || e.target.closest("#hud")) return;
    const pad = e.target.closest("#touch");
    if (!pad && e.pointerType === "mouse") return;
    e.preventDefault();
    const near = (el, m) => { const r = el.getBoundingClientRect(); return e.clientX > r.left - m && e.clientX < r.right + m && e.clientY > r.top - m && e.clientY < r.bottom + m; };
    const f = { mode: "drag", x: e.clientX, y: e.clientY, dir: 0 };
    if (near($("tj"), 14)) { f.mode = "jump"; jump = true; }
    else if (near($("tl").parentNode, 18)) { f.mode = "pad"; f.dir = padDir(e.clientX); }
    fingers.set(e.pointerId, f); steerTouch();
  });
  addEventListener("pointermove", (e) => {
    const f = fingers.get(e.pointerId);
    if (!f) return;
    if (f.mode === "pad") f.dir = padDir(e.clientX);
    else if (f.mode === "drag") {
      const dx = e.clientX - f.x;
      if (Math.abs(dx) > DRAG) f.x = e.clientX - Math.sign(dx) * DRAG; // so turning back is instant
      f.dir = Math.max(-1, Math.min(1, (e.clientX - f.x) / DRAG));
      if (Math.abs(f.dir) < 0.12) f.dir = 0;
      if (f.y - e.clientY > FLICK) { jump = true; f.y = e.clientY; }
      else if (e.clientY > f.y) f.y = e.clientY;
    }
    steerTouch();
  });
  for (const t of ["pointerup", "pointercancel"]) addEventListener(t, (e) => { if (fingers.delete(e.pointerId)) steerTouch(); });
  for (const t of ["gesturestart", "dblclick"]) document.addEventListener(t, (e) => e.preventDefault()); // no accidental zoom on iPhone
  addEventListener("contextmenu", (e) => e.preventDefault());
  addEventListener("blur", pause);
  document.addEventListener("visibilitychange", () => { if (document.hidden) { pause(); if (ac) ac.suspend().catch(() => {}); } else if (ac) ac.resume().catch(() => {}); });
  const click = (id, fn) => $(id).addEventListener("click", () => { fn(); $(id).blur(); });
  click("play", go); click("again", start); click("home", toMenu); click("quit", toMenu); click("resume", () => { wakeSound(); show("play"); });
  click("prev", () => cycle(-1)); click("next", () => cycle(1)); click("stop", pause); click("mute", mute);
  $("view").addEventListener("webglcontextlost", (e) => { e.preventDefault(); pause(); });
  $("view").addEventListener("webglcontextrestored", () => view.setup());

  // ---- things that happen in the run -----------------------------------------
  const WHY = { tree: "Hugged a tree!", rock: "Found a rock!", snowman: "Sorry, snowman!", log: "Tripped on a log!" };
  function react(e) {
    const z = game.dist;
    if (e.type === "jump") tone("sine", 260, 560, 0.18, 0.25);
    else if (e.type === "ramp") { tone("sawtooth", 200, 800, 0.35, 0.12); pop("Big air!"); }
    else if (e.type === "land") { hiss(900, 0.22, 0.5); view.burst(16, game.x, 0, z, 0, 1.5, game.speed * 0.8, 2.6, 0.13); }
    else if (e.type === "gift") {
      streak = clock - streakAt < 1.2 ? Math.min(streak + 1, 7) : 0; streakAt = clock;
      tone("triangle", 660 * Math.pow(2, streak / 12 * 2), 990 * Math.pow(2, streak / 12 * 2), 0.16, 0.3);
      view.burst(10, e.x, e.y + 0.6, z, 0, 2, game.speed, 3, 0.1);
      $("gifts").textContent = save.gifts + game.gifts;
    } else if (e.type === "close") { tone("square", 880, 1320, 0.09, 0.06); pop("Close one! +10"); }
    else if (e.type === "crash") {
      hiss(500, 0.7, 1.2); tone("sine", 150, 45, 0.4, 0.6);
      view.burst(80, game.x, 0.5, z, 0, 3, 2, 6, 0.2);
      const record = finish();
      $("why").textContent = record ? "New best!" : WHY[e.kind];
      $("oScore").textContent = game.score; $("oBest").textContent = save.best; $("oGifts").textContent = game.gifts;
      $("stop").hidden = $("touch").hidden = true;
      if (touching && navigator.vibrate) navigator.vibrate(60);
    }
  }

  // ---- frame loop --------------------------------------------------------------
  let slow = 0, quick = 0;
  function tune(ms) { // keep the frame rate up by drawing fewer pixels
    if (ms > 100) return;
    slow = ms > 22 ? slow + 1 : Math.max(0, slow - 0.5);
    quick = ms < 17.5 ? quick + 1 : 0;
    if (slow > 40 && view.scale > 0.5) { view.scale = Math.max(0.5, view.scale - 0.15); slow = quick = 0; tune.drops = (tune.drops || 0) + 1; }
    else if (quick > 900 && view.scale < 1 && (tune.drops || 0) < 4) { view.scale = Math.min(1, view.scale + 0.15); quick = 0; }
  }
  function frame(now) {
    requestAnimationFrame(frame);
    const ms = Math.min(250, now - last); last = now;
    tune(ms);
    const dt = Math.min(ms / 1000, 0.1), moving = state === "play";
    if (state !== "pause") clock += dt;
    if (moving && game.alive) {
      acc += dt;
      const dir = touch.dir || (keys.right ? 1 : 0) - (keys.left ? 1 : 0);
      while (acc >= STEP && game.alive) { game.step(STEP, { dir, jump }); jump = false; acc -= STEP; }
      for (const e of game.events) react(e);
      game.events.length = 0;
      if (game.score !== shown) $("score").textContent = shown = game.score;
      const k = Math.min(1, dt * 12);
      lean += (-game.vx * 0.03 - lean) * k;
      pitch += ((game.grounded ? 0 : Math.max(-0.35, Math.min(0.4, game.vy * 0.045))) - pitch) * k;
      if (game.alive && game.grounded && Math.random() < dt * (12 + Math.abs(game.vx) * 6)) {
        view.burst(1, game.x - Math.sign(game.vx) * 0.4, 0, game.dist - 0.9, -game.vx * 0.3, 1.4, game.speed * 0.55, 1.1, 0.1);
      }
    } else if (!game.alive) {
      crashTime += dt;
      if (state === "play" && crashTime > 1.1) show("over");
    }
    if (ac) {
      const on = moving && game.alive, s = (game.speed - 17) / 25;
      wind.gain.setTargetAtTime(on ? 0.1 + s * 0.22 : 0, ac.currentTime, 0.1);
      windTone.frequency.setTargetAtTime((game.grounded ? 500 : 900) + s * 900 + Math.abs(game.vx) * 40, ac.currentTime, 0.08);
    }
    view.frame({ game, time: clock, dt: state === "pause" ? 0 : dt, sled: state === "menu" ? pick : save.sled, lean, pitch, crash: crashTime, menu: state === "menu", calm });
  }
  window.powderRun = { get state() { return state; }, get game() { return game; }, view, save }; // used by the browser test
  drawMute(); show("menu"); requestAnimationFrame((t) => { last = t; frame(t); });
})();
