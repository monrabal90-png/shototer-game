/* CamShooter: shooter de realidad aumentada con la cámara del móvil.
 * - IA de detección de personas (COCO-SSD, TensorFlow.js) en el propio móvil.
 * - Cada jugador se registra con una foto de cuerpo entero; se guarda su
 *   "huella de color" (ropa del torso y de las piernas) para saber a quién das.
 * - Multijugador P2P con PeerJS: el que crea la partida hace de servidor.
 */
(() => {
  'use strict';

  // ---------- Ajustes del juego ----------
  const CFG = {
    peerPrefix: 'camshooter-v1-',
    maxHp: 100,
    damage: 25,
    magazine: 8,
    reloadMs: 1500,
    fireCooldownMs: 280,
    respawnMs: 5000,
    matchThreshold: 0.72,   // parecido mínimo (0-1) para reconocer a un jugador
    minScore: 0.35,          // confianza mínima de la IA para "persona"
    aimMargin: 0.04,         // margen extra alrededor de la persona para contar impacto
  };

  // ---------- Armas ----------
  const WEAPONS = {
    glock:    { name: 'Rápida',       magazine: 15, damage: 20, cooldown: 170, reload: 1400, tone: 2200 },
    pistola:  { name: 'Equilibrada', magazine: 8,  damage: 34, cooldown: 320, reload: 1600, tone: 1500 },
    revolver: { name: 'Potente',    magazine: 6,  damage: 50, cooldown: 650, reload: 2300, tone: 900 },
  };

  // ---------- Utilidades DOM ----------
  const $ = (id) => document.getElementById(id);
  const video = $('video');
  const overlay = $('overlay');
  const octx = overlay.getContext('2d');
  const work = document.createElement('canvas');
  const wctx = work.getContext('2d', { willReadFrequently: true });

  function show(screen) {
    document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === 'scr-' + screen));
    state.screen = screen;
  }
  function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

  // ---------- Estado ----------
  const state = {
    screen: 'home',
    mode: null,          // 'host' | 'client' | 'practice'
    name: '',
    myId: null,
    mySig: null,
    myThumb: null,
    facing: 'environment',
    stream: null,
    model: null,
    detections: [],      // [{bbox:[x,y,w,h], score, match}]
    roster: {},          // id -> {name, sig, thumb}
    stats: {},           // id -> {hp, kills, deaths, alive}
    phase: 'lobby',      // 'lobby' | 'playing' | 'ended'
    uiPhase: 'lobby',
    killsToWin: 5,
    gameMode: 'ffa',     // 'ffa' | 'teams'
    oneShot: false,
    round: 1, roundWins: { A: 0, B: 0 }, winnerTeam: null,
    winner: null,
    weapon: localStorage.getItem('cs-weapon') in WEAPONS ? localStorage.getItem('cs-weapon') : 'glock',
    ammo: CFG.magazine,
    reloading: false,
    lastShot: 0,
    code: null,
  };

  // ---------- Cámara ----------
  async function startCamera(facing) {
    if (state.stream && state.facing === facing) return;
    stopCamera();
    state.facing = facing;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Este navegador no permite usar la cámara. Abre la web con https:// en Chrome o Safari.');
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: facing }, width: { ideal: 1280 }, height: { ideal: 720 } },
    });
    state.stream = stream;
    video.srcObject = stream;
    await video.play().catch(() => {});
    await new Promise((r) => (video.readyState >= 2 ? r() : video.addEventListener('loadeddata', r, { once: true })));
    const mirror = facing === 'user';
    video.classList.toggle('mirror', mirror);
    overlay.classList.toggle('mirror', mirror);
  }
  function stopCamera() {
    if (state.stream) state.stream.getTracks().forEach((t) => t.stop());
    state.stream = null;
    video.srcObject = null;
  }

  // ---------- IA ----------
  async function loadModel() {
    try {
      await tf.ready();
      state.model = await cocoSsd.load({ base: 'lite_mobilenet_v2', modelUrl: 'model/model.json' });
      $('model-status').textContent = 'IA lista ✓ (' + tf.getBackend() + ')';
    } catch (e) {
      console.error(e);
      $('model-status').textContent = 'No se pudo cargar la IA. Revisa la conexión y recarga.';
    }
  }
  async function detectPersons(source) {
    if (!state.model) return [];
    const preds = await state.model.detect(source, 6, CFG.minScore);
    return preds.filter((p) => p.class === 'person');
  }

  // ---------- Huella de color ----------
  // Histograma de color de la ropa del torso y de las piernas.
  // 3 cajas de "sin color" (negro / gris / blanco) + 12 tonos x 2 saturaciones.
  const BINS = 27;
  function histRegion(data, w, h, x0, x1, y0, y1) {
    const hist = new Float32Array(BINS);
    let n = 0;
    for (let y = Math.floor(y0 * h); y < Math.floor(y1 * h); y++) {
      for (let x = Math.floor(x0 * w); x < Math.floor(x1 * w); x++) {
        const i = (y * w + x) * 4;
        const r = data[i] / 255, g = data[i + 1] / 255, b = data[i + 2] / 255;
        const max = Math.max(r, g, b), min = Math.min(r, g, b);
        const v = max, d = max - min, s = max === 0 ? 0 : d / max;
        let bin;
        if (v < 0.18) bin = 0;
        else if (s < 0.22) bin = v < 0.62 ? 1 : 2;
        else {
          let hh;
          if (max === r) hh = ((g - b) / d) % 6;
          else if (max === g) hh = (b - r) / d + 2;
          else hh = (r - g) / d + 4;
          hh = (hh * 60 + 360) % 360;
          bin = 3 + Math.floor(hh / 30) * 2 + (s < 0.5 ? 0 : 1);
        }
        hist[bin]++;
        n++;
      }
    }
    // Suavizado: comparte un poco con tonos vecinos (tolera cambios de luz)
    const out = new Array(BINS).fill(0);
    for (let k = 0; k < BINS; k++) {
      if (k < 3) { out[k] += hist[k]; continue; }
      const hue = Math.floor((k - 3) / 2), sat = (k - 3) % 2;
      out[k] += hist[k] * 0.6;
      out[3 + ((hue + 1) % 12) * 2 + sat] += hist[k] * 0.2;
      out[3 + ((hue + 11) % 12) * 2 + sat] += hist[k] * 0.2;
    }
    return out.map((v) => (n ? v / n : 0));
  }
  function signature(source, bbox) {
    const [bx, by, bw, bh] = bbox;
    const W = 32, H = 64;
    work.width = W; work.height = H;
    wctx.drawImage(source, bx, by, bw, bh, 0, 0, W, H);
    const { data } = wctx.getImageData(0, 0, W, H);
    return {
      torso: histRegion(data, W, H, 0.25, 0.75, 0.2, 0.52),
      legs: histRegion(data, W, H, 0.28, 0.72, 0.56, 0.9),
    };
  }
  function bhatta(p, q) { let s = 0; for (let i = 0; i < p.length; i++) s += Math.sqrt(p[i] * q[i]); return s; }
  function similarity(a, b) { return 0.62 * bhatta(a.torso, b.torso) + 0.38 * bhatta(a.legs, b.legs); }

  // Compara una persona con los jugadores registrados (menos yo).
  function identify(sig) {
    let best = null, bestScore = 0;
    for (const [id, p] of Object.entries(state.roster)) {
      if (id === state.myId || !p.sig) continue;
      const sc = similarity(sig, p.sig);
      if (sc > bestScore) { bestScore = sc; best = id; }
    }
    return bestScore >= CFG.matchThreshold ? { id: best, score: bestScore } : { id: null, score: bestScore };
  }

  // ---------- Registro con foto ----------
  let snapCanvas = null, snapSig = null, snapThumb = null;

  async function goRegister() {
    show('register');
    $('reg-review').classList.add('hidden');
    try {
      await startCamera(state.facing === 'environment' && !state.registeredOnce ? 'user' : state.facing);
    } catch (e) { return cameraError(e); }
    detectLoop();
  }

  async function snap() {
    const btn = $('btn-snap');
    btn.disabled = true;
    const secs = state.facing === 'user' ? 5 : 3;
    for (let i = secs; i > 0; i--) {
      $('reg-count').textContent = i;
      beep(660, 0.08);
      await sleep(1000);
    }
    $('reg-count').textContent = '';
    beep(990, 0.12);
    const c = document.createElement('canvas');
    c.width = video.videoWidth; c.height = video.videoHeight;
    c.getContext('2d').drawImage(video, 0, 0);
    btn.disabled = false;
    const persons = await detectPersons(c);
    if (!persons.length) {
      alertMsg('No se ve a ninguna persona. Aléjate un poco para que se te vea entero y vuelve a intentarlo.');
      return;
    }
    persons.sort((a, b) => b.bbox[2] * b.bbox[3] - a.bbox[2] * a.bbox[3]);
    const p = persons[0];
    const [x, y, w, h] = p.bbox;
    snapCanvas = c;
    snapSig = signature(c, p.bbox);
    const t = document.createElement('canvas');
    t.width = 72; t.height = 128;
    const tc = t.getContext('2d');
    tc.fillStyle = '#000'; tc.fillRect(0, 0, 72, 128);
    const scale = Math.min(72 / w, 128 / h);
    const dw = w * scale, dh = h * scale;
    if (state.facing === 'user') { tc.translate(72, 0); tc.scale(-1, 1); }
    tc.drawImage(c, x, y, w, h, (72 - dw) / 2, (128 - dh) / 2, dw, dh);
    snapThumb = t.toDataURL('image/jpeg', 0.7);
    $('reg-thumb').src = snapThumb;
    $('btn-accept').classList.remove('hidden');
    const ratio = h / c.height;
    $('reg-info').textContent = ratio < 0.45
      ? 'Sales algo pequeño. Funciona, pero mejor si te acercas un poco.'
      : (y < 4 || y + h > c.height - 4) ? 'Parece que no sales entero. Mejor de la cabeza a los pies.' : 'Perfecto, se te ve bien.';
    $('reg-review').classList.remove('hidden');
  }

  function acceptPhoto() {
    state.mySig = snapSig;
    state.myThumb = snapThumb;
    state.registeredOnce = true;
    $('reg-review').classList.add('hidden');
    afterRegister();
  }

  // ---------- Red (PeerJS) ----------
  let peer = null;
  const conns = {};      // solo host: peerId -> conn
  let hostConn = null;   // solo cliente

  function randomCode() {
    const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let s = ''; for (let i = 0; i < 4; i++) s += A[Math.floor(Math.random() * A.length)];
    return s;
  }

  // Servidores para que los móviles se encuentren aunque estén en redes distintas (wifi / datos)
  const PEER_OPTS = {
    debug: 1,
    config: {
      iceServers: [
        { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
        { urls: 'stun:stun.cloudflare.com:3478' },
        { urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'], username: 'peerjs', credential: 'peerjsp' },
        { urls: ['turn:eu-0.turn.peerjs.com:3478?transport=tcp', 'turn:us-0.turn.peerjs.com:3478?transport=tcp'], username: 'peerjs', credential: 'peerjsp' },
      ].concat(Array.isArray(window.CAMSHOOTER_TURN) ? window.CAMSHOOTER_TURN : []),
    },
  };
  function connStatus(t) { $('lobby-msg').textContent = t; }

  function startHost() {
    return new Promise((resolve, reject) => {
      const code = randomCode();
      peer = new Peer(CFG.peerPrefix + code, PEER_OPTS);
      peer.on('open', () => {
        state.code = code;
        state.myId = 'host';
        resolve();
      });
      peer.on('error', (e) => {
        if (e.type === 'unavailable-id') { peer.destroy(); startHost().then(resolve, reject); }
        else if (!state.code) { console.error(e); reject(connErr('server')); }
        else netError(e);
      });
      peer.on('connection', (conn) => {
        conn.on('open', () => { conns[conn.peer] = conn; });
        conn.on('data', (msg) => hostHandle(conn.peer, msg));
        conn.on('close', () => removePlayer(conn.peer));
        conn.on('error', () => removePlayer(conn.peer));
      });
      peer.on('disconnected', () => { try { peer.reconnect(); } catch (_) {} });
    });
  }

  // Errores de conexión explicados para el jugador
  function connErr(kind, code) {
    const msgs = {
      server: ['Sin conexión al servidor de partidas', 'Este móvil no consigue llegar al servidor que pone en contacto a los jugadores. Comprueba que tienes internet (abre otra web) y pulsa Reintentar.'],
      nogame: ['No existe la partida ' + code, 'Revisa que el código es el que sale en el móvil del anfitrión, y que el anfitrión sigue en la pantalla de la sala (si cierra o recarga la web, la partida desaparece).'],
      nat: ['El móvil del anfitrión no responde', 'La partida existe, pero los dos móviles no consiguen conectarse entre ellos. Suele pasar cuando uno va con datos móviles y el otro con wifi, o con wifis que bloquean juegos. Solución rápida: conectad los dos móviles a la misma wifi (o compartid datos desde un móvil al otro) y pulsad Reintentar.'],
    };
    const e = new Error(msgs[kind][1]);
    e.title = msgs[kind][0];
    e.kind = kind;
    return e;
  }

  function startClient(code) {
    return new Promise((resolve, reject) => {
      if (peer) { try { peer.destroy(); } catch (_) {} }
      peer = new Peer(PEER_OPTS);
      let done = false, stage = 'server';
      const fail = (err) => { if (done) return; done = true; clearTimeout(timer); try { peer.destroy(); } catch (_) {} reject(err); };
      const timer = setTimeout(() => fail(connErr(stage === 'server' ? 'server' : 'nat', code)), 25000);
      connStatus('Conectando con el servidor de partidas…');
      peer.on('open', () => {
        stage = 'search';
        connStatus('Buscando la partida ' + code + '…');
        hostConn = peer.connect(CFG.peerPrefix + code, { reliable: true });
        // Si en 4 s no hay error de "no existe", la partida existe y estamos enlazando los móviles
        setTimeout(() => { if (!done) { stage = 'link'; connStatus('Partida encontrada. Conectando con el móvil del anfitrión… (puede tardar unos segundos)'); } }, 4000);
        const pc = () => hostConn && hostConn.peerConnection;
        const watch = setInterval(() => {
          if (done) return clearInterval(watch);
          const p = pc();
          if (p && (p.iceConnectionState === 'failed')) { clearInterval(watch); fail(connErr('nat', code)); }
        }, 500);
        hostConn.on('open', () => {
          if (done) return;
          done = true; clearTimeout(timer); clearInterval(watch);
          state.code = code;
          state.myId = peer.id;
          hostConn.send({ t: 'join', name: state.name, sig: state.mySig, thumb: state.myThumb });
          resolve();
        });
        hostConn.on('data', clientHandle);
        hostConn.on('error', () => fail(connErr('nat', code)));
        hostConn.on('close', () => {
          if (!done) return fail(connErr('nat', code));
          if (leaving) return;
          toast('Se ha perdido la conexión con la partida'); leaving = true; setTimeout(() => location.reload(), 2500);
        });
      });
      peer.on('error', (e) => {
        console.error(e);
        if (!done) fail(e.type === 'peer-unavailable' ? connErr('nogame', code) : connErr(stage === 'server' ? 'server' : 'nat', code));
        else netError(e);
      });
    });
  }

  function send(msg) {
    if (state.mode === 'host') hostHandle('host', msg);
    else if (state.mode === 'client' && hostConn) hostConn.send(msg);
    else if (state.mode === 'practice') practiceHandle(msg);
  }

  // --- Lógica del host (es quien manda) ---
  function broadcast(msg) {
    for (const c of Object.values(conns)) { try { c.send(msg); } catch (_) {} }
    clientHandle(msg);
  }
  function sendRoster() { broadcast({ t: 'roster', roster: state.roster }); }
  function sendStats() { broadcast({ t: 'stats', stats: state.stats, phase: state.phase, killsToWin: state.killsToWin, winner: state.winner, gameMode: state.gameMode, oneShot: state.oneShot, round: state.round, roundWins: state.roundWins, winnerTeam: state.winnerTeam }); }
  const TEAM_NAME = { A: 'Rojo', B: 'Azul' };
  function teamOf(id) { return state.roster[id] && state.roster[id].team; }
  function smallerTeam() { const n = { A: 0, B: 0 }; Object.values(state.roster).forEach((p) => p.team && n[p.team]++); return n.A <= n.B ? 'A' : 'B'; }

  function freshStats() { return { hp: CFG.maxHp, kills: 0, deaths: 0, alive: true }; }

  function hostHandle(from, msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'join') {
      if (Object.keys(state.roster).length >= 12) return;
      state.roster[from] = { name: String(msg.name || 'Jugador').slice(0, 14), sig: msg.sig, thumb: msg.thumb, team: smallerTeam() };
      state.stats[from] = freshStats();
      // en equipos, si se une a media ronda espera a la siguiente
      if (state.gameMode === 'teams' && state.phase !== 'lobby') state.stats[from].alive = false;
      sendRoster(); sendStats();
      broadcast({ t: 'feed', text: state.roster[from].name + ' se ha unido' });
    } else if (msg.t === 'shot') {
      if (state.phase !== 'playing') return;
      const sh = state.stats[from], tg = state.stats[msg.target];
      if (!sh || !tg || from === msg.target || !sh.alive || !tg.alive) return;
      if (state.gameMode === 'teams' && teamOf(from) === teamOf(msg.target)) return;   // sin fuego amigo
      const wpn = WEAPONS[msg.weapon] || WEAPONS.glock;
      tg.hp = Math.max(0, tg.hp - (state.oneShot ? CFG.maxHp : wpn.damage));
      broadcast({ t: 'hit', shooter: from, target: msg.target, hp: tg.hp });
      if (tg.hp <= 0) {
        tg.alive = false; tg.deaths++; sh.kills++;
        broadcast({ t: 'kill', shooter: from, target: msg.target });
        if (state.gameMode === 'teams') {
          checkRoundEnd();   // en equipos no se reaparece hasta la siguiente ronda
        } else if (sh.kills >= state.killsToWin) {
          state.phase = 'ended'; state.winner = from;
        } else {
          setTimeout(() => {
            if (state.phase === 'playing' && state.stats[msg.target]) {
              Object.assign(state.stats[msg.target], { hp: CFG.maxHp, alive: true });
              sendStats();
            }
          }, CFG.respawnMs);
        }
      }
      sendStats();
    } else if (msg.t === 'start' && from === 'host') {
      state.killsToWin = msg.killsToWin || 5;
      state.phase = 'playing'; state.winner = null;
      state.round = 1; state.roundWins = { A: 0, B: 0 }; state.winnerTeam = null;
      for (const id of Object.keys(state.stats)) state.stats[id] = freshStats();
      sendStats();
    } else if (msg.t === 'settings' && from === 'host') {
      if (state.phase === 'playing' || state.phase === 'roundEnd') return;
      state.gameMode = msg.gameMode === 'teams' ? 'teams' : 'ffa';
      state.oneShot = !!msg.oneShot;
      sendStats();
    } else if (msg.t === 'team') {
      if (state.phase === 'playing' || state.phase === 'roundEnd' || !state.roster[from]) return;
      state.roster[from].team = state.roster[from].team === 'A' ? 'B' : 'A';
      sendRoster();
    }
  }

  // --- Equipos: fin de ronda cuando un equipo se queda sin nadie vivo ---
  function checkRoundEnd() {
    if (state.gameMode !== 'teams' || state.phase !== 'playing') return;
    const alive = { A: 0, B: 0 };
    for (const id of Object.keys(state.stats)) { const t = teamOf(id); if (t && state.stats[id].alive) alive[t]++; }
    if (alive.A > 0 && alive.B > 0) return;
    const win = alive.A > 0 ? 'A' : 'B';
    state.roundWins[win]++;
    broadcast({ t: 'round', winTeam: win, round: state.round, roundWins: state.roundWins });
    if (state.roundWins[win] >= 2 || state.round >= 3) {
      state.phase = 'ended';
      state.winnerTeam = state.roundWins.A > state.roundWins.B ? 'A' : 'B';
      sendStats();
      return;
    }
    state.phase = 'roundEnd';
    sendStats();
    setTimeout(() => {
      if (state.phase !== 'roundEnd') return;
      state.round++;
      for (const id of Object.keys(state.stats)) Object.assign(state.stats[id], { hp: CFG.maxHp, alive: true });
      state.phase = 'playing';
      sendStats();
    }, 6000);
  }
  function removePlayer(id) {
    if (!state.roster[id]) return;
    const name = state.roster[id].name;
    delete state.roster[id]; delete state.stats[id]; delete conns[id];
    sendRoster(); sendStats();
    checkRoundEnd();
    broadcast({ t: 'feed', text: name + ' se ha ido' });
  }

  // --- Lo que recibe cada jugador ---
  function clientHandle(msg) {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.t) {
      case 'roster': state.roster = msg.roster; renderLobby(); renderScores(); break;
      case 'stats': {
        // uiPhase aparte: en el anfitrión "phase" ya lo ha cambiado su propia lógica
        const prevPhase = state.uiPhase;
        state.stats = msg.stats; state.phase = msg.phase; state.killsToWin = msg.killsToWin; state.winner = msg.winner;
        Object.assign(state, { gameMode: msg.gameMode || 'ffa', oneShot: !!msg.oneShot, round: msg.round || 1, roundWins: msg.roundWins || { A: 0, B: 0 }, winnerTeam: msg.winnerTeam });
        state.uiPhase = msg.phase;
        if (state.phase === 'playing' && prevPhase === 'roundEnd') { $('board').classList.add('hidden'); setDeadFx(false); state.ammo = WEAPONS[state.weapon].magazine; state.reloading = false; toast('¡Ronda ' + state.round + '!'); beep(880, 0.2); }
        else if (state.phase === 'playing' && prevPhase !== 'playing') enterGame();
        if (state.phase === 'ended' && prevPhase !== 'ended') setTimeout(showEnd, 1800);
        renderLobby(); renderHud(); renderScores();
        break;
      }
      case 'hit':
        if (msg.target === state.myId) { hurt(); }
        if (msg.shooter === state.myId) { hitMarker(); }
        break;
      case 'kill': {
        const s = nameOf(msg.shooter), v = nameOf(msg.target);
        feed(s + ' ☠ ' + v);
        if (msg.target === state.myId) showDead(s);
        if (msg.shooter === state.myId) killBanner(v);
        break;
      }
      case 'feed': feed(msg.text); break;
      case 'round': {
        if (msg.roundWins) state.roundWins = msg.roundWins;
        // se espera un poco para que se vea la animación de la última baja
        setTimeout(() => {
          const mine = teamOf(state.myId) === msg.winTeam;
          if (state.phase === 'ended') return;   // si ya terminó la partida, se muestra el resultado final
          setDeadFx(false);
          $('board-title').innerHTML = (mine ? '¡Ronda ganada!' : 'Ronda perdida') + '<br><small>Ronda ' + msg.round + ' para el equipo <span class="team-' + msg.winTeam + '">' + TEAM_NAME[msg.winTeam] + '</span></small>';
          renderScores();
          $('btn-again').classList.add('hidden');
          $('board').classList.remove('hidden');
          beep(mine ? 660 : 200, 0.3);
        }, 1800);
        break;
      }
    }
  }
  function nameOf(id) { return (state.roster[id] && state.roster[id].name) || '?'; }

  // --- Modo práctica: cualquier persona es un objetivo ---
  function practiceHandle(msg) {
    if (msg.t === 'shot') {
      const st = state.stats.target;
      st.hp -= (WEAPONS[msg.weapon] || WEAPONS.glock).damage;
      hitMarker();
      if (st.hp <= 0) { st.kills++; st.hp = CFG.maxHp; toast('¡Objetivo eliminado! (' + st.kills + ')'); beep(220, 0.25, 'square'); }
      renderScores();
    }
  }

  // ---------- Flujo de pantallas ----------
  async function onHost() {
    if (!readName()) return;
    state.mode = 'host';
    state.after = 'host';
    goRegister();
  }
  async function onJoin() {
    if (!readName()) return;
    const code = $('in-code').value.trim().toUpperCase();
    if (code.length !== 4) { $('home-msg').textContent = 'Escribe el código de 4 letras de la partida.'; return; }
    state.mode = 'client';
    state.joinCode = code;
    goRegister();
  }
  // ---------- Entrenamiento con patos ----------
  async function onDucks() {
    unlockAudio();
    const gyroP = Ducks.enableGyro();   // se llama aquí, en el toque, porque el iPhone lo exige
    state.name = $('in-name').value.trim() || 'Yo';
    state.mode = 'ducks';
    state.myId = 'me';
    state.roster = { me: { name: state.name } };
    state.stats = {};
    state.phase = 'playing';
    try { await startCamera('environment'); } catch (e) { return cameraError(e); }
    await gyroP;
    enterGame();
  }
  function startDuckRound() {
    state.ammo = WEAPONS[state.weapon].magazine; state.reloading = false; renderHud();
    state.phase = 'playing';
    toast(Ducks.gyro ? 'Gira el móvil para apuntar a los patos' : 'Toca los patos para disparar');
    Ducks.start({
      onHud: (h) => {
        $('score-mini').innerHTML = '<b>' + h.score + ' pts</b><br>⏱ ' + h.timeLeft + ' s' + (h.combo > 1 ? '<br>Racha x' + h.combo : '');
      },
      onEnd: (r) => {
        state.phase = 'ended';
        $('board-title').textContent = r.record ? '🏆 ¡Nuevo récord!' : 'Fin del entrenamiento';
        $('board-list').innerHTML =
          '<div class="player"><span class="n">Puntos</span><span class="s">' + r.score + '</span></div>' +
          '<div class="player"><span class="n">Patos cazados</span><span class="s">' + r.hits + '</span></div>' +
          '<div class="player"><span class="n">Puntería</span><span class="s">' + r.acc + '%</span></div>' +
          '<div class="player"><span class="n">Récord</span><span class="s">' + r.best + '</span></div>';
        $('btn-again').classList.remove('hidden');
        $('board').classList.remove('hidden');
      },
    });
  }

  async function onPractice() {
    state.name = $('in-name').value.trim() || 'Yo';
    state.mode = 'practice';
    state.myId = 'me';
    state.roster = { me: { name: state.name } };
    state.stats = { me: freshStats(), target: { hp: CFG.maxHp, kills: 0 } };
    state.phase = 'playing';
    try { await startCamera('environment'); } catch (e) { return cameraError(e); }
    enterGame();
  }
  function readName() {
    state.name = $('in-name').value.trim();
    if (!state.name) { $('home-msg').textContent = 'Primero escribe tu nombre.'; $('in-name').focus(); return false; }
    if (!state.model) { $('home-msg').textContent = 'Espera un momento, la IA aún se está cargando.'; return false; }
    localStorage.setItem('cs-name', state.name);
    unlockAudio();
    return true;
  }

  async function afterRegister() {
    $('lobby-msg').textContent = 'Conectando…';
    show('lobby');
    state.connError = null;
    $('conn-error').classList.add('hidden');
    try {
      if (state.mode === 'host') {
        await startHost();
        state.roster.host = { name: state.name, sig: state.mySig, thumb: state.myThumb, team: 'A' };
        state.stats.host = freshStats();
        sendRoster(); sendStats();
      } else {
        await startClient(state.joinCode);
      }
      $('lobby-msg').textContent = state.mode === 'host' ? 'Cuando estéis todos, pulsa Empezar.' : 'Esperando a que el creador empiece la partida…';
    } catch (e) {
      state.connError = e;
      $('lobby-msg').textContent = '';
      $('conn-error-title').textContent = (e && e.title) || 'No se ha podido conectar';
      $('conn-error-text').textContent = (e && e.message) || 'Error de conexión';
      $('conn-error').classList.remove('hidden');
      if (navigator.vibrate) navigator.vibrate(200);
    }
    $('lobby-code').textContent = state.code || '----';
    const isHost = state.mode === 'host';
    $('btn-start').classList.toggle('hidden', !isHost);
    $('lbl-kills').classList.toggle('hidden', !isHost);
    $('lbl-mode').classList.toggle('hidden', !isHost);
    $('lbl-life').classList.toggle('hidden', !isHost);
    renderLobby();
  }

  function renderLobby() {
    const ids = Object.keys(state.roster);
    const teams = state.gameMode === 'teams';
    const row = (id) => {
      const p = state.roster[id];
      return '<div class="player' + (id === state.myId ? ' me' : '') + '"><img src="' + (p.thumb || '') + '" alt=""><span class="n">' + esc(p.name) + '</span>' + (id === 'host' ? '<span class="s">anfitrión</span>' : '') + '</div>';
    };
    $('lobby-players').innerHTML = teams
      ? ['A', 'B'].map((t) => '<div class="teamhead team-' + t + '">Equipo ' + TEAM_NAME[t] + '</div>' + ids.filter((id) => teamOf(id) === t).map(row).join('')).join('')
      : ids.map(row).join('');
    $('btn-team').classList.toggle('hidden', !teams);
    $('lbl-kills').classList.toggle('hidden', state.mode !== 'host' || teams);
    $('sel-mode').value = state.gameMode; $('sel-life').value = state.oneShot ? 'one' : 'life';
    const n = { A: 0, B: 0 }; ids.forEach((id) => teamOf(id) && n[teamOf(id)]++);
    const teamsOk = !teams || (n.A > 0 && n.B > 0);
    $('btn-start').disabled = ids.length < 2 || !teamsOk;
    if (state.connError) return;   // no tapar el aviso de error
    const rules = (teams ? 'Por equipos, 3 rondas' : 'Todos contra todos') + ' · ' + (state.oneShot ? 'un solo disparo' : 'con vida');
    if (state.mode === 'host' && ids.length < 2) $('lobby-msg').textContent = 'Código: ' + state.code + '. Esperando a otro jugador…';
    else if (state.mode === 'host' && !teamsOk) $('lobby-msg').textContent = 'Cada equipo necesita al menos un jugador.';
    else if (state.mode === 'host') $('lobby-msg').textContent = rules + '. Cuando estéis todos, pulsa Empezar.';
    else if (state.mode === 'client') $('lobby-msg').textContent = rules + '. Esperando a que el anfitrión empiece…';
  }

  async function enterGame() {
    show('game');
    $('board').classList.add('hidden');
    setDeadFx(false);
    state.ammo = WEAPONS[state.weapon].magazine; state.reloading = false;
    try { await startCamera('environment'); } catch (e) { return cameraError(e); }
    renderHud(); renderScores();
    document.body.classList.toggle('ducks-mode', state.mode === 'ducks');
    document.body.classList.toggle('solo-mode', state.mode === 'ducks' || state.mode === 'practice');
    if (state.mode === 'ducks') startDuckRound();
    else detectLoop();
  }

  // ---------- Bucle de detección y dibujo ----------
  let loopRunning = false;
  async function detectLoop() {
    if (loopRunning) return;
    loopRunning = true;
    while (state.screen === 'game' || state.screen === 'register') {
      if (video.readyState >= 2 && state.model) {
        try {
          const persons = await detectPersons(video);
          state.detections = persons.map((p) => {
            const d = { bbox: p.bbox, score: p.score, match: null };
            if (state.screen === 'game' && state.mode !== 'practice') {
              d.sig = signature(video, p.bbox);
              d.match = identify(d.sig);
            }
            return d;
          });
          state.detectedAt = performance.now();
        } catch (e) { console.warn(e); }
        draw();
      }
      await sleep(30);
    }
    loopRunning = false;
    octx.clearRect(0, 0, overlay.width, overlay.height);
  }

  // Convierte coordenadas del vídeo a pantalla (object-fit: cover)
  function mapper() {
    const W = overlay.clientWidth, H = overlay.clientHeight;
    const vw = video.videoWidth, vh = video.videoHeight;
    const s = Math.max(W / vw, H / vh);
    const ox = (W - vw * s) / 2, oy = (H - vh * s) / 2;
    return { W, H, s, ox, oy };
  }

  function targetUnderCrosshair() {
    const cx = video.videoWidth / 2, cy = video.videoHeight / 2;
    const mx = video.videoWidth * CFG.aimMargin;
    let best = null;
    for (const d of state.detections) {
      const [x, y, w, h] = d.bbox;
      if (cx >= x - mx && cx <= x + w + mx && cy >= y - mx && cy <= y + h + mx) {
        if (!best || w * h < best.bbox[2] * best.bbox[3]) best = d;
      }
    }
    return best;
  }

  function draw() {
    const dpr = window.devicePixelRatio || 1;
    const m = mapper();
    if (overlay.width !== Math.round(m.W * dpr)) { overlay.width = Math.round(m.W * dpr); overlay.height = Math.round(m.H * dpr); }
    octx.setTransform(dpr, 0, 0, dpr, 0, 0);
    octx.clearRect(0, 0, m.W, m.H);
    const aimed = state.screen === 'game' ? targetUnderCrosshair() : null;
    $('crosshair').classList.toggle('on', !!aimed);
    for (const d of state.detections) {
      const [x, y, w, h] = d.bbox;
      const X = m.ox + x * m.s, Y = m.oy + y * m.s, Wd = w * m.s, Hd = h * m.s;
      let color = '#ffffffaa', label = '';
      if (state.screen === 'register') { color = '#2fd16b'; label = 'Persona detectada'; }
      else if (state.mode === 'practice') { color = '#ff3b3b'; label = 'OBJETIVO'; }
      else if (d.match && d.match.id) {
        const st = state.stats[d.match.id];
        const mate = state.gameMode === 'teams' && teamOf(d.match.id) === teamOf(state.myId);
        color = st && st.alive === false ? '#888' : mate ? '#4dd2ff' : '#ff3b3b';
        label = (mate ? '🛡 ' : '') + nameOf(d.match.id) + (st ? (st.alive === false ? '  fuera' : '  ' + st.hp + '♥') : '');
      } else label = '¿?';
      octx.strokeStyle = color; octx.lineWidth = d === aimed ? 4 : 2;
      cornerBox(X, Y, Wd, Hd);
      if (label) {
        octx.save();
        // si el vídeo va en espejo, el texto se vuelve a girar para leerse bien
        if (overlay.classList.contains('mirror')) { octx.translate(X + Wd / 2, 0); octx.scale(-1, 1); octx.translate(-(X + Wd / 2), 0); }
        octx.font = 'bold 15px system-ui, sans-serif';
        const tw = octx.measureText(label).width;
        octx.fillStyle = '#000b';
        octx.fillRect(X + Wd / 2 - tw / 2 - 6, Y - 24, tw + 12, 20);
        octx.fillStyle = color; octx.textAlign = 'center';
        octx.fillText(label, X + Wd / 2, Y - 9);
        octx.restore();
      }
    }
  }
  function cornerBox(x, y, w, h) {
    const l = Math.min(w, h) * 0.22;
    octx.beginPath();
    octx.moveTo(x, y + l); octx.lineTo(x, y); octx.lineTo(x + l, y);
    octx.moveTo(x + w - l, y); octx.lineTo(x + w, y); octx.lineTo(x + w, y + l);
    octx.moveTo(x + w, y + h - l); octx.lineTo(x + w, y + h); octx.lineTo(x + w - l, y + h);
    octx.moveTo(x + l, y + h); octx.lineTo(x, y + h); octx.lineTo(x, y + h - l);
    octx.stroke();
  }

  // ---------- Disparo ----------
  function fire(px, py) {
    if (state.screen !== 'game' || state.phase !== 'playing') return;
    const me = state.stats[state.myId];
    if (me && me.alive === false) return;
    const now = performance.now();
    const W = WEAPONS[state.weapon];
    if (state.reloading || now - state.lastShot < W.cooldown) return;
    if (state.ammo <= 0) { reload(); return; }
    state.lastShot = now;
    state.ammo--;
    shotSound();
    const aimX = px != null ? px : $('fx').clientWidth / 2, aimY = py != null ? py : $('fx').clientHeight / 2;
    tracer(aimX, aimY);
    if (navigator.vibrate) navigator.vibrate(25);
    renderHud();

    if (state.mode === 'ducks') {
      const pts = Ducks.shoot(aimX, aimY);
      if (pts) { hitMarker(); toast('+' + pts); }
      if (state.ammo <= 0) setTimeout(reload, 250);
      return;
    }

    const d = targetUnderCrosshair();
    if (d) {
      if (state.mode === 'practice') send({ t: 'shot', target: 'target', weapon: state.weapon });
      else {
        // Huella con el fotograma actual para ser lo más exacto posible
        const sig = signature(video, d.bbox);
        const m = identify(sig);
        if (m.id && state.gameMode === 'teams' && teamOf(m.id) === teamOf(state.myId)) toast('¡Es de tu equipo!');
        else if (m.id) send({ t: 'shot', target: m.id, weapon: state.weapon });
        else toast('Persona no reconocida');
      }
    }
    if (state.ammo <= 0) setTimeout(reload, 250);
  }
  function reload() {
    const W = WEAPONS[state.weapon];
    if (state.reloading || state.ammo === W.magazine) return;
    state.reloading = true;
    renderHud();
    beep(330, 0.05); setTimeout(() => beep(440, 0.05), W.reload - 500);
    setTimeout(() => { state.ammo = W.magazine; state.reloading = false; renderHud(); }, W.reload);
  }

  // ---------- HUD ----------
  function renderHud() {
    const me = state.stats[state.myId];
    if (me && state.mode !== 'practice') {
      $('hp-bar').style.width = (me.hp / CFG.maxHp * 100) + '%';
      $('hp-bar').classList.toggle('low', me.hp <= 25);
      $('hp-text').textContent = me.hp;
      if (me.alive && document.body.classList.contains('is-dead')) setDeadFx(false);
    } else {
      $('hp-bar').style.width = '100%'; $('hp-text').textContent = state.mode === 'ducks' ? 'Entrenamiento' : 'Práctica';
    }
    const mag = WEAPONS[state.weapon].magazine;
    $('ammo').textContent = state.reloading ? 'Recargando…' : (mag <= 8 ? '▮'.repeat(state.ammo) + '  ' : '') + state.ammo + '/' + mag;
  }
  function sortedIds() {
    return Object.keys(state.stats).filter((id) => state.roster[id]).sort((a, b) => (state.stats[b].kills - state.stats[a].kills) || (state.stats[a].deaths - state.stats[b].deaths));
  }
  function renderScores() {
    if (state.mode === 'ducks') return;
    if (state.mode === 'practice') {
      const t = state.stats.target;
      $('score-mini').innerHTML = 'Objetivo: ' + t.hp + '♥<br>Eliminados: ' + t.kills;
      return;
    }
    const ids = sortedIds();
    const row = (id) => {
      const p = state.roster[id], s = state.stats[id];
      return '<tr class="' + (id === state.myId ? 'me' : '') + (s.alive ? '' : ' out') + '"><td><img src="' + (p.thumb || '') + '" alt="">' + esc(p.name) + (id === state.myId ? ' (tú)' : '') + '</td>' +
        '<td class="' + (s.alive ? 'st-ok' : 'st-out') + '">' + (s.alive ? (state.oneShot ? 'vivo' : s.hp + '♥') : (state.gameMode === 'teams' ? '☠ fuera' : '☠')) + '</td><td>' + s.kills + '</td><td>' + s.deaths + '</td></tr>';
    };
    const head = '<tr><th>Jugador</th><th>Estado</th><th>Bajas</th><th>Muertes</th></tr>';
    if (state.gameMode === 'teams') {
      const alive = { A: 0, B: 0 };
      ids.forEach((id) => { const t = teamOf(id); if (t && state.stats[id].alive) alive[t]++; });
      $('score-mini').innerHTML = '<b>Ronda ' + state.round + '/3</b><br><span class="team-A">Rojo ' + state.roundWins.A + '</span> - <span class="team-B">' + state.roundWins.B + ' Azul</span><br>Vivos: <span class="team-A">' + alive.A + '</span> vs <span class="team-B">' + alive.B + '</span>';
      const left = Math.max(0, 3 - state.round);
      const pl = (n, s, p) => n + ' ' + (n === 1 ? s : p);
      $('board-list').innerHTML = '<div class="sbinfo">Ronda ' + state.round + ' de 3 · ' + (state.phase === 'ended' ? 'partida terminada' : 'después de esta ' + (left === 1 ? 'queda 1' : 'quedan ' + left) + ' como máximo') + '<br>Gana el primer equipo que llegue a 2 rondas</div>' +
        '<table class="sb">' + ['A', 'B'].map((t) => {
          const kills = ids.filter((id) => teamOf(id) === t).reduce((n, id) => n + state.stats[id].kills, 0);
          return '<tr class="teamrow"><td colspan="4" class="team-' + t + '">Equipo ' + TEAM_NAME[t] + ' · ' + state.roundWins[t] + (state.roundWins[t] === 1 ? ' ronda' : ' rondas') + ' · ' + pl(alive[t], 'vivo', 'vivos') + ' · ' + pl(kills, 'baja', 'bajas') + '</td></tr>' + head +
            ids.filter((id) => teamOf(id) === t).map(row).join('');
        }).join('') + '</table>';
      return;
    }
    $('score-mini').innerHTML = '<b>A ' + state.killsToWin + ' bajas</b><br>' + ids.slice(0, 4).map((id) => esc(nameOf(id)) + ' ' + state.stats[id].kills).join('<br>');
    $('board-list').innerHTML = '<div class="sbinfo">Gana el primero que llegue a ' + state.killsToWin + ' bajas</div><table class="sb">' + head + ids.map(row).join('') + '</table>';
  }
  function openBoard() { if (state.mode === 'practice' || state.mode === 'ducks') return; renderScores(); $('board-title').textContent = 'Marcador'; $('btn-again').classList.add('hidden'); $('board').classList.remove('hidden'); }
  function showEnd() {
    renderScores();
    setDeadFx(false);
    if (state.gameMode === 'teams') {
      const t = state.winnerTeam;
      $('board-title').innerHTML = (teamOf(state.myId) === t ? '🏆 ¡Tu equipo gana!' : '🏆 Gana el equipo <span class="team-' + t + '">' + TEAM_NAME[t] + '</span>') + '<br><small>' + state.roundWins.A + ' - ' + state.roundWins.B + ' en rondas</small>';
    } else $('board-title').textContent = state.winner === state.myId ? '🏆 ¡Has ganado!' : '🏆 Gana ' + nameOf(state.winner);
    $('btn-again').classList.toggle('hidden', state.mode !== 'host');
    $('board').classList.remove('hidden');
  }
  // Animación de baja para quien dispara
  let kbT;
  function killBanner(victim) {
    const kb = $('killbanner');
    kb.querySelector('.kb-text').textContent = '¡Has eliminado a ' + victim + '!';
    kb.classList.remove('show'); void kb.offsetWidth; kb.classList.add('show');
    clearTimeout(kbT); kbT = setTimeout(() => kb.classList.remove('show'), 1700);
    if (navigator.vibrate) navigator.vibrate([40, 30, 40]);
    beep(523, 0.1, 'square'); setTimeout(() => beep(784, 0.18, 'square'), 110);
  }
  // Animación de eliminado para quien muere
  function setDeadFx(on) {
    document.body.classList.toggle('is-dead', on);
    $('dead').classList.toggle('hidden', !on);
  }
  function showDead(by) {
    $('dead-by').textContent = 'Te ha eliminado ' + by;
    document.body.classList.remove('is-dead'); void document.body.offsetWidth;
    setDeadFx(true);
    if (navigator.vibrate) navigator.vibrate([200, 80, 400]);
    beep(300, 0.25, 'sawtooth'); setTimeout(() => beep(180, 0.35, 'sawtooth'), 220); setTimeout(() => beep(90, 0.6, 'sawtooth'), 500);
    if (state.gameMode === 'teams') { $('dead-respawn').textContent = 'Estás fuera hasta la siguiente ronda. Tu equipo sigue jugando.'; return; }
    $('dead-respawn').innerHTML = 'Reapareces en <b id="dead-count">5</b>';
    let n = Math.round(CFG.respawnMs / 1000);
    $('dead-count').textContent = n;
    const iv = setInterval(() => { n--; $('dead-count').textContent = Math.max(0, n); if (n <= 0) clearInterval(iv); }, 1000);
  }
  function hurt() {
    document.body.classList.remove('hurt'); void document.body.offsetWidth; document.body.classList.add('hurt');
    if (navigator.vibrate) navigator.vibrate([80, 40, 120]);
    beep(120, 0.15, 'sawtooth');
  }
  function hitMarker() {
    const h = $('hitmark'); h.classList.remove('show'); void h.offsetWidth; h.classList.add('show');
    beep(1200, 0.05, 'square');
  }
  let toastT;
  function toast(t) { $('toast').textContent = t; clearTimeout(toastT); toastT = setTimeout(() => ($('toast').textContent = ''), 1600); }
  function feed(t) {
    const el = document.createElement('div'); el.textContent = t; $('feed').prepend(el);
    setTimeout(() => el.remove(), 4000);
  }
  function alertMsg(t) { toast(''); $('reg-info').textContent = t; $('reg-thumb').removeAttribute('src'); $('reg-review').classList.remove('hidden'); $('btn-accept').classList.add('hidden'); }

  // ---------- Sonido (sintetizado, sin archivos) ----------
  let actx = null;
  function unlockAudio() {
    try { actx = actx || new (window.AudioContext || window.webkitAudioContext)(); actx.resume(); } catch (_) {}
  }
  function beep(freq, dur, type = 'sine') {
    if (!actx) return;
    const o = actx.createOscillator(), g = actx.createGain();
    o.type = type; o.frequency.value = freq;
    g.gain.setValueAtTime(0.15, actx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, actx.currentTime + dur);
    o.connect(g).connect(actx.destination); o.start(); o.stop(actx.currentTime + dur);
  }
  function shotSound() {
    if (!actx) return;
    const len = Math.floor(actx.sampleRate * 0.18);
    const buf = actx.createBuffer(1, len, actx.sampleRate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < len; i++) ch[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3);
    const src = actx.createBufferSource(); src.buffer = buf;
    const f = actx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = WEAPONS[state.weapon].tone;
    const g = actx.createGain(); g.gain.value = 0.9;
    src.connect(f).connect(g).connect(actx.destination); src.start();
  }

  // ---------- Efecto de bala ----------
  // Dos trazadoras salen de las esquinas de abajo y se juntan en la mira, con un destello en el centro.
  const fx = $('fx'), fctx = fx.getContext('2d');
  const tracers = [];
  let fxRunning = false;
  function tracer(ax, ay) {
    const W = WEAPONS[state.weapon];
    const big = W.damage >= 50 ? 1.8 : W.damage >= 30 ? 1.3 : 1;
    tracers.push({ t0: performance.now(), big, side: -1, ax, ay }, { t0: performance.now(), big, side: 1, ax, ay });
    if (!fxRunning) { fxRunning = true; requestAnimationFrame(fxStep); }
  }
  function fxStep(now) {
    const dpr = window.devicePixelRatio || 1, w = fx.clientWidth, h = fx.clientHeight;
    if (fx.width !== Math.round(w * dpr)) { fx.width = Math.round(w * dpr); fx.height = Math.round(h * dpr); }
    fctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    fctx.clearRect(0, 0, w, h);
    const DUR = 180;
    for (let i = tracers.length - 1; i >= 0; i--) {
      const tr = tracers[i], p = (now - tr.t0) / DUR;
      if (p >= 1.6) { tracers.splice(i, 1); continue; }
      const cx = tr.ax != null ? tr.ax : w / 2, cy = tr.ay != null ? tr.ay : h / 2;
      const sx = w / 2 + tr.side * w * 0.42, sy = h + 10;
      const head = Math.min(1, p), tail = Math.max(0, p - 0.35);
      const hx = sx + (cx - sx) * head, hy = sy + (cy - sy) * head;
      const tx = sx + (cx - sx) * tail, ty = sy + (cy - sy) * tail;
      if (p < 1.05) {
        const g = fctx.createLinearGradient(tx, ty, hx, hy);
        g.addColorStop(0, 'rgba(255,170,40,0)'); g.addColorStop(1, 'rgba(255,240,180,0.95)');
        fctx.strokeStyle = g; fctx.lineWidth = 4 * tr.big * (1 - head * 0.6); fctx.lineCap = 'round';
        fctx.beginPath(); fctx.moveTo(tx, ty); fctx.lineTo(hx, hy); fctx.stroke();
      }
      if (p >= 0.9 && tr.side === 1) {   // destello al llegar a la mira
        const q = (p - 0.9) / 0.7, r = (14 + 26 * q) * tr.big;
        const rg = fctx.createRadialGradient(cx, cy, 0, cx, cy, r);
        rg.addColorStop(0, `rgba(255,255,220,${0.9 * (1 - q)})`); rg.addColorStop(0.5, `rgba(255,160,40,${0.5 * (1 - q)})`); rg.addColorStop(1, 'rgba(255,100,0,0)');
        fctx.fillStyle = rg; fctx.beginPath(); fctx.arc(cx, cy, r, 0, Math.PI * 2); fctx.fill();
      }
    }
    if (tracers.length) requestAnimationFrame(fxStep);
    else { fxRunning = false; fctx.clearRect(0, 0, w, h); }
  }
  function pickWeapon(id) {
    state.weapon = id;
    localStorage.setItem('cs-weapon', id);
    document.querySelectorAll('#weapons button').forEach((b) => b.classList.toggle('sel', b.dataset.w === id));
  }

  // ---------- Errores ----------
  function cameraError(e) {
    console.error(e);
    show('home');
    $('home-msg').textContent = (e && e.name === 'NotAllowedError')
      ? 'Necesitas dar permiso a la cámara para jugar.'
      : 'No se pudo abrir la cámara: ' + ((e && e.message) || e);
  }
  function netError(e) { console.error(e); toast('Problema de conexión: ' + (e.type || e.message || '')); }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------- Eventos ----------
  $('in-name').value = localStorage.getItem('cs-name') || '';
  const urlCode = new URLSearchParams(location.search).get('sala');
  if (urlCode) $('in-code').value = urlCode.toUpperCase().slice(0, 4);
  document.querySelectorAll('#weapons button').forEach((b) => (b.onclick = () => pickWeapon(b.dataset.w)));
  pickWeapon(state.weapon);
  $('btn-host').onclick = onHost;
  $('btn-join').onclick = onJoin;
  $('btn-practice').onclick = () => { unlockAudio(); onPractice(); };
  $('btn-snap').onclick = snap;
  $('btn-flip').onclick = async () => { try { await startCamera(state.facing === 'user' ? 'environment' : 'user'); } catch (e) { cameraError(e); } };
  $('btn-retake').onclick = () => { $('reg-review').classList.add('hidden'); $('btn-accept').classList.remove('hidden'); };
  $('btn-accept').onclick = acceptPhoto;
  $('btn-start').onclick = () => { unlockAudio(); send({ t: 'start', killsToWin: +$('sel-kills').value }); };
  $('btn-again').onclick = () => {
    if (state.mode === 'ducks') { $('board').classList.add('hidden'); startDuckRound(); }
    else send({ t: 'start', killsToWin: state.killsToWin });
  };
  $('btn-ducks').onclick = onDucks;
  $('btn-retry').onclick = () => afterRegister();   // reintenta sin repetir la foto
  $('btn-home').onclick = () => { leaving = true; location.href = location.pathname; };
  const sendSettings = () => send({ t: 'settings', gameMode: $('sel-mode').value, oneShot: $('sel-life').value === 'one' });
  $('sel-mode').onchange = sendSettings;
  $('sel-life').onchange = sendSettings;
  $('btn-team').onclick = () => send({ t: 'team' });
  // Sin giroscopio: en el entrenamiento se dispara tocando el pato
  $('scr-game').addEventListener('pointerdown', (e) => {
    if (state.mode !== 'ducks' || Ducks.gyro || e.target.closest('button') || e.target.closest('.modal')) return;
    unlockAudio(); fire(e.clientX, e.clientY);
  });
  $('btn-board').onclick = openBoard;
  $('btn-board-close').onclick = () => $('board').classList.add('hidden');
  $('btn-reload').onclick = reload;

  // Salir: hay que mantener pulsado 1,5 s para no salir sin querer
  const exitBtn = $('btn-exit');
  const EXIT_MS = 1500;
  let exitStartAt = 0, exitRaf = 0;
  // el relleno se anima desde JavaScript (no con transiciones CSS) para que funcione igual en todos los móviles
  function exitTick() {
    if (!exitStartAt) return;
    const p = Math.min(1, (performance.now() - exitStartAt) / EXIT_MS);
    $('exit-fill').style.transform = 'scaleY(' + p + ')';
    if (p >= 1) { exitStartAt = 0; if (navigator.vibrate) navigator.vibrate(60); leaveGame(); return; }
    exitRaf = requestAnimationFrame(exitTick);
  }
  function exitStart(e) {
    e.preventDefault();
    if (exitStartAt) return;
    $('exit-hint').textContent = state.mode === 'host' ? 'Mantén pulsado: la partida terminará para todos' : 'Mantén pulsado para salir';
    $('exit-hint').classList.add('show');
    exitStartAt = performance.now();
    cancelAnimationFrame(exitRaf);
    exitRaf = requestAnimationFrame(exitTick);
  }
  function exitCancel() {
    if (!exitStartAt) return;
    exitStartAt = 0;
    cancelAnimationFrame(exitRaf);
    $('exit-fill').style.transform = 'scaleY(0)';
    setTimeout(() => $('exit-hint').classList.remove('show'), 600);
  }
  exitBtn.addEventListener('contextmenu', (e) => e.preventDefault());
  exitBtn.addEventListener('touchstart', exitStart, { passive: false });
  exitBtn.addEventListener('mousedown', exitStart);
  ['touchend', 'touchcancel', 'mouseup', 'mouseleave'].forEach((ev) => exitBtn.addEventListener(ev, exitCancel));
  function leaveGame() {
    leaving = true;
    try { if (hostConn) hostConn.close(); if (peer) peer.destroy(); } catch (_) {}
    stopCamera();
    location.href = location.pathname;
  }

  // Durante la partida, el botón "atrás" del móvil no te saca del juego
  let leaving = false;
  history.pushState({ cs: 1 }, '');
  window.addEventListener('popstate', () => {
    if (state.screen !== 'home' && !leaving) { history.pushState({ cs: 1 }, ''); toast('Para salir, mantén pulsado ⏻'); }
  });
  window.addEventListener('beforeunload', (e) => {
    if (state.screen !== 'home' && !leaving) { e.preventDefault(); e.returnValue = ''; }
  });
  const fireBtn = $('btn-fire');
  fireBtn.addEventListener('touchstart', (e) => { e.preventDefault(); unlockAudio(); fire(); }, { passive: false });
  fireBtn.addEventListener('mousedown', () => { unlockAudio(); fire(); });
  document.addEventListener('gesturestart', (e) => e.preventDefault());
  window.addEventListener('resize', () => state.detections.length && draw());

  // Exponer para pruebas
  window.CamShooter = { state, signature, similarity, identify, CFG, WEAPONS, send };

  loadModel();
})();
