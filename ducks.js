/* Entrenamiento con patos.
 * Los patos viven "en el mundo": tienen un ángulo (izquierda/derecha y arriba/abajo).
 * Con el giroscopio, al girar el móvil la mira se mueve entre ellos, como si estuvieran de verdad ahí.
 * Si el móvil no tiene sensor (o no da permiso), los patos cruzan la pantalla y se dispara tocándolos.
 */
(() => {
  'use strict';
  const ROUND_MS = 60000;
  const MAX_DUCKS = 3;

  const canvas = document.getElementById('ducks');
  const ctx = canvas.getContext('2d');

  const S = {
    running: false,
    gyro: false,          // true si el giroscopio funciona
    yaw: 0, pitch: 0,     // hacia dónde mira el móvil (grados)
    rawYaw: null,
    ducks: [],
    feathers: [],
    score: 0, hits: 0, shots: 0, combo: 0,
    endAt: 0, nextSpawn: 0,
    onEnd: null, onHud: null,
    last: 0,
  };

  // ---------- Sensor de orientación ----------
  function angleDiff(a, b) { let d = a - b; while (d > 180) d -= 360; while (d < -180) d += 360; return d; }
  function onOrient(e) {
    if (e.alpha == null || e.beta == null) return;
    // Móvil en vertical: alpha = giro sobre sí mismo (brújula), beta = inclinación (90 = recto)
    const yaw = -e.alpha;
    const pitch = e.beta - 90;
    if (S.rawYaw == null) { S.rawYaw = yaw; S.yaw = yaw; S.pitch = pitch; }
    // suavizado para que la mira no tiemble
    S.yaw += angleDiff(yaw, S.yaw) * 0.35;
    S.pitch += (pitch - S.pitch) * 0.35;
    S.gyro = true;
  }
  async function enableGyro() {
    try {
      if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
        const r = await DeviceOrientationEvent.requestPermission();   // iPhone pide permiso
        if (r !== 'granted') return false;
      }
      if (typeof DeviceOrientationEvent === 'undefined') return false;
      window.addEventListener('deviceorientation', onOrient);
      // espera un poco a ver si llegan datos de verdad
      await new Promise((r) => setTimeout(r, 600));
      return S.gyro;
    } catch (_) { return false; }
  }

  // ---------- Proyección mundo -> pantalla ----------
  function pxPerDeg() { return canvas.clientHeight / 55; }
  function toScreen(d) {
    const w = canvas.clientWidth, h = canvas.clientHeight, k = pxPerDeg();
    if (S.gyro) return { x: w / 2 + angleDiff(d.yaw, S.yaw) * k, y: h / 2 - (d.pitch - S.pitch) * k };
    return { x: w / 2 + d.yaw * k, y: h / 2 - d.pitch * k };
  }

  // ---------- Patos ----------
  function spawn(now) {
    const dir = Math.random() < 0.5 ? 1 : -1;
    const gold = Math.random() < 0.12;
    const w = canvas.clientWidth, k = pxPerDeg();
    // sin giroscopio los patos salen justo fuera de la pantalla; con él, a un lado de donde miras
    const edge = S.gyro ? 35 + Math.random() * 30 : (w / 2) / k + 4;
    const base = S.gyro ? S.yaw : 0;
    const basePitch = S.gyro ? 0 : 0;
    const speed = (gold ? 22 : 9 + Math.random() * 8) * (1 + Math.min(S.hits, 20) * 0.03);
    S.ducks.push({
      yaw: base - dir * edge, pitch: basePitch + (S.gyro ? 2 + Math.random() * 22 : -12 + Math.random() * 30),
      vy: dir * speed, vp: (Math.random() - 0.4) * 4,
      wob: Math.random() * 6, dir, gold, travelled: 0, maxTravel: edge * 2 + 10,
      size: gold ? 0.8 : 1, state: 'fly', t: 0, born: now,
    });
  }

  function update(dt, now) {
    if (now > S.nextSpawn && S.ducks.filter((d) => d.state === 'fly').length < MAX_DUCKS) {
      spawn(now);
      S.nextSpawn = now + 900 + Math.random() * 1400;
    }
    for (const d of S.ducks) {
      d.t += dt;
      if (d.state === 'fly') {
        d.yaw += d.vy * dt; d.travelled += Math.abs(d.vy * dt);
        d.pitch += (d.vp + Math.sin(d.t * 3 + d.wob) * 3) * dt;
        if (d.travelled > d.maxTravel) { d.state = 'gone'; S.combo = 0; }
      } else if (d.state === 'hit') {
        d.fall = (d.fall || 0) + 60 * dt;
        d.pitch -= d.fall * dt;
        if (d.t > 1.6) d.state = 'gone';
      }
    }
    S.ducks = S.ducks.filter((d) => d.state !== 'gone');
    for (const f of S.feathers) { f.x += f.vx * dt; f.y += f.vy * dt; f.vy += 120 * dt; f.life -= dt; f.rot += f.vr * dt; }
    S.feathers = S.feathers.filter((f) => f.life > 0);
  }

  function drawDuck(d, p) {
    const s = (canvas.clientHeight / 900) * 70 * d.size;
    ctx.save();
    ctx.translate(p.x, p.y);
    if (d.state === 'hit') ctx.rotate(Math.PI * 0.8 * d.dir);
    ctx.scale(d.dir * s / 40, s / 40);
    const body = d.gold ? '#f2c230' : '#8a5a34';
    const head = d.gold ? '#ffe27a' : '#1f8a4c';
    const wingUp = Math.sin(d.t * 14) > 0;
    // cuerpo
    ctx.fillStyle = body; ctx.strokeStyle = '#2a1a0e'; ctx.lineWidth = 2.5;
    ctx.beginPath(); ctx.ellipse(0, 0, 30, 18, -0.1, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    // cola
    ctx.beginPath(); ctx.moveTo(-26, -6); ctx.lineTo(-42, -14); ctx.lineTo(-36, 4); ctx.closePath(); ctx.fill(); ctx.stroke();
    // cuello blanco + cabeza
    ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.ellipse(22, -12, 7, 5, 0.4, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = head; ctx.beginPath(); ctx.arc(30, -22, 13, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    // pico
    ctx.fillStyle = '#ff9d1c'; ctx.beginPath(); ctx.moveTo(40, -24); ctx.quadraticCurveTo(56, -22, 54, -16); ctx.lineTo(40, -17); ctx.closePath(); ctx.fill(); ctx.stroke();
    // ojo
    ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(33, -26, 4.5, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#000'; ctx.beginPath();
    if (d.state === 'hit') { ctx.lineWidth = 2; ctx.moveTo(30, -29); ctx.lineTo(36, -23); ctx.moveTo(36, -29); ctx.lineTo(30, -23); ctx.stroke(); }
    else { ctx.arc(34.5, -26, 2.2, 0, Math.PI * 2); ctx.fill(); }
    // ala
    ctx.fillStyle = d.gold ? '#d9a514' : '#6b4226'; ctx.lineWidth = 2.5;
    ctx.beginPath();
    if (d.state === 'hit') ctx.ellipse(-2, -4, 16, 8, 0, 0, Math.PI * 2);
    else if (wingUp) { ctx.moveTo(-10, -6); ctx.quadraticCurveTo(-4, -46, 18, -38); ctx.quadraticCurveTo(10, -14, 8, -4); }
    else { ctx.moveTo(-10, 0); ctx.quadraticCurveTo(-2, 34, 18, 30); ctx.quadraticCurveTo(10, 10, 8, 0); }
    ctx.closePath(); ctx.fill(); ctx.stroke();
    ctx.restore();
    if (d.gold && d.state === 'fly') {
      ctx.fillStyle = '#fff6'; ctx.beginPath(); ctx.arc(p.x + Math.sin(d.t * 9) * s * 0.6, p.y - s * 0.5, 2.5, 0, Math.PI * 2); ctx.fill();
    }
  }

  function draw() {
    const dpr = window.devicePixelRatio || 1, w = canvas.clientWidth, h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    for (const d of S.ducks) {
      const p = toScreen(d);
      const r = 40;
      if (p.x < -r || p.x > w + r || p.y < -r || p.y > h + r) {
        if (d.state === 'fly') arrow(p, w, h, d.gold);
        continue;
      }
      drawDuck(d, p);
    }
    for (const f of S.feathers) {
      ctx.save(); ctx.translate(f.x, f.y); ctx.rotate(f.rot); ctx.globalAlpha = Math.min(1, f.life);
      ctx.fillStyle = f.c; ctx.beginPath(); ctx.ellipse(0, 0, 7, 2.5, 0, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    }
  }
  // flecha en el borde que indica hacia dónde girar para ver un pato
  function arrow(p, w, h, gold) {
    const cx = w / 2, cy = h / 2, a = Math.atan2(p.y - cy, p.x - cx);
    const m = 34;
    const x = Math.max(m, Math.min(w - m, p.x)), y = Math.max(m + 60, Math.min(h - m - 120, p.y));
    ctx.save(); ctx.translate(x, y); ctx.rotate(a);
    ctx.fillStyle = gold ? '#ffd34d' : '#ffffffcc'; ctx.strokeStyle = '#000a'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(14, 0); ctx.lineTo(-8, -10); ctx.lineTo(-4, 0); ctx.lineTo(-8, 10); ctx.closePath(); ctx.fill(); ctx.stroke();
    ctx.restore();
  }

  function loop(now) {
    if (!S.running) return;
    const dt = Math.min(0.05, (now - (S.last || now)) / 1000);
    S.last = now;
    update(dt, now);
    draw();
    hud(now);
    if (now >= S.endAt) { finish(); return; }
    requestAnimationFrame(loop);
  }
  function hud(now) {
    if (S.onHud) S.onHud({ score: S.score, timeLeft: Math.max(0, Math.ceil((S.endAt - now) / 1000)), combo: S.combo, gyro: S.gyro });
  }
  function finish() {
    S.running = false;
    const acc = S.shots ? Math.round((S.hits / S.shots) * 100) : 0;
    const best = Math.max(S.score, +localStorage.getItem('cs-ducks-best') || 0);
    const record = S.score > (+localStorage.getItem('cs-ducks-best') || 0);
    localStorage.setItem('cs-ducks-best', best);
    if (S.onEnd) S.onEnd({ score: S.score, hits: S.hits, shots: S.shots, acc, best, record });
  }

  // ---------- API ----------
  window.Ducks = {
    enableGyro,
    get gyro() { return S.gyro; },
    _debug() { return S.ducks.map((d) => Object.assign(toScreen(d), { state: d.state, gold: d.gold })); },
    start({ onHud, onEnd }) {
      Object.assign(S, { ducks: [], feathers: [], score: 0, hits: 0, shots: 0, combo: 0, onHud, onEnd, last: 0 });
      const now = performance.now();
      S.endAt = now + ROUND_MS; S.nextSpawn = now + 600;
      S.running = true;
      requestAnimationFrame(loop);
    },
    stop() { S.running = false; ctx.clearRect(0, 0, canvas.width, canvas.height); },
    // Dispara al punto (x, y) de la pantalla. Devuelve los puntos ganados (0 si falla).
    shoot(x, y) {
      if (!S.running) return 0;
      S.shots++;
      const s = (canvas.clientHeight / 900) * 70;
      let best = null, bestD = Infinity;
      for (const d of S.ducks) {
        if (d.state !== 'fly') continue;
        const p = toScreen(d);
        const dist = Math.hypot(p.x - x, p.y - (y + s * 0.1));
        if (dist < s * d.size * 0.95 && dist < bestD) { best = d; bestD = dist; }
      }
      if (!best) { S.combo = 0; return 0; }
      best.state = 'hit'; best.t = 0;
      S.hits++; S.combo++;
      const pts = (best.gold ? 300 : 100) + (S.combo - 1) * 20;
      S.score += pts;
      const p = toScreen(best);
      for (let i = 0; i < 10; i++) S.feathers.push({ x: p.x, y: p.y, vx: (Math.random() - 0.5) * 220, vy: -Math.random() * 160, life: 1.2, rot: Math.random() * 6, vr: (Math.random() - 0.5) * 8, c: best.gold ? '#ffe27a' : (i % 2 ? '#8a5a34' : '#fff') });
      return pts;
    },
  };
})();
