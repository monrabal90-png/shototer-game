/* Red del juego a través de un servidor de mensajes público (MQTT por WebSocket seguro).
 *
 * Antes los móviles intentaban conectarse directamente entre ellos (WebRTC) y muchas redes lo bloquean.
 * Ahora todos hablan con un servidor público de mensajes, que funciona con cualquier wifi o con datos.
 * No hace falta crear ninguna cuenta.
 *
 * Privacidad: el servidor es público, así que todos los mensajes van cifrados (AES-GCM) con una clave
 * que sale del código de la partida, y el nombre del canal tampoco revela el código.
 *
 * API:
 *   Net.host(code, { onMsg(from, msg), onLeave(id), onStatus(text) })  -> Promise
 *   Net.join(code, { onMsg(msg), onLost(), onStatus(text) })          -> Promise<miId>
 *   Net.toHost(msg)   (jugador -> anfitrión)
 *   Net.toAll(msg)    (anfitrión -> todos)
 *   Net.close()
 */
(() => {
  'use strict';
  const BROKERS = (Array.isArray(window.CAMSHOOTER_BROKERS) && window.CAMSHOOTER_BROKERS.length)
    ? window.CAMSHOOTER_BROKERS
    // primero uno por el puerto 443 (el de las webs normales), que casi ninguna red bloquea
    : ['wss://mqtt.eclipseprojects.io:443/mqtt', 'wss://broker.hivemq.com:8884/mqtt', 'wss://broker.emqx.io:8084/mqtt', 'wss://test.mosquitto.org:8081/mqtt'];
  const PING_MS = 4000, LOST_MS = 16000;

  const enc = new TextEncoder(), dec = new TextDecoder();
  let client = null, key = null, base = null, myId = null, isHost = false;
  let timers = [];
  const lastSeen = {};

  function hex(buf) { return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join(''); }
  async function setup(code) {
    code = code.toUpperCase();
    base = 'camshooter/v2/' + hex(await crypto.subtle.digest('SHA-256', enc.encode('canal:' + code))).slice(0, 24);
    const raw = await crypto.subtle.importKey('raw', enc.encode(code), 'PBKDF2', false, ['deriveKey']);
    key = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: enc.encode('camshooter-sal-v2'), iterations: 150000, hash: 'SHA-256' },
      raw, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  async function seal(obj) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj))));
    const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
    return out;
  }
  async function open(payload) {
    try {
      const b = new Uint8Array(payload);
      if (b.length < 13) return null;
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.slice(0, 12) }, key, b.slice(12));
      return JSON.parse(dec.decode(pt));
    } catch (_) { return null; }   // mensaje de otra partida o corrupto: se ignora
  }

  // Conecta a un servidor; se rinde a los 7 s
  function connect(url, opts) {
    return new Promise((resolve, reject) => {
      const c = mqtt.connect(url, Object.assign({ keepalive: 20, connectTimeout: 7000, reconnectPeriod: 0, clean: true, protocolVersion: 4 }, opts));
      const t = setTimeout(() => { c.end(true); reject(new Error('timeout')); }, 7500);
      c.once('connect', () => { clearTimeout(t); resolve(c); });
      c.once('error', (e) => { clearTimeout(t); c.end(true); reject(e); });
    });
  }
  // Tras conectar, si se cae se reconecta solo
  function keepAlive(c) { c.options.reconnectPeriod = 2000; }
  function pub(topic, obj, opts) { return seal(obj).then((p) => client && client.publish(topic, p, Object.assign({ qos: 1 }, opts))); }
  function every(ms, fn) { const id = setInterval(fn, ms); timers.push(id); }
  const rid = () => Math.random().toString(36).slice(2, 10);

  window.Net = {
    async host(code, h) {
      await setup(code);
      isHost = true; myId = 'host';
      const will = { topic: base + '/meta', payload: new Uint8Array(0), retain: true, qos: 1 };   // si el anfitrión se cae, la partida "desaparece"
      let lastErr;
      for (const url of BROKERS) {
        h.onStatus && h.onStatus('Conectando con el servidor de partidas…');
        try { client = await connect(url, { clientId: 'cs_h_' + rid(), will }); window.Net.broker = url; break; } catch (e) { lastErr = e; }
      }
      if (!client) throw Object.assign(new Error('server'), { kind: 'server', cause: lastErr });
      keepAlive(client);
      client.on('message', async (topic, payload) => {
        if (topic !== base + '/h') return;
        const m = await open(payload);
        if (!m || !m.from) return;
        lastSeen[m.from] = Date.now();
        if (m.msg && m.msg.t === 'bye') { h.onLeave(m.from); return; }
        if (m.msg && m.msg.t === 'ping') return;
        h.onMsg(m.from, m.msg);
      });
      client.on('connect', () => { client.subscribe(base + '/h', { qos: 1 }); pub(base + '/meta', { t: 'meta', at: Date.now() }, { retain: true }); });
      await new Promise((r) => client.subscribe(base + '/h', { qos: 1 }, r));
      await pub(base + '/meta', { t: 'meta', at: Date.now() }, { retain: true });
      every(PING_MS, () => pub(base + '/a', { t: 'ping' }));
      // quien deja de dar señales 16 s se da por ido
      every(3000, () => { const now = Date.now(); for (const id of Object.keys(lastSeen)) if (now - lastSeen[id] > LOST_MS) { delete lastSeen[id]; h.onLeave(id); } });
    },

    async join(code, h) {
      await setup(code);
      isHost = false; myId = 'c' + rid();
      const will = { topic: base + '/h', payload: await seal({ from: myId, msg: { t: 'bye' } }), qos: 1 };
      let reached = false;
      for (const url of BROKERS) {
        h.onStatus && h.onStatus('Conectando con el servidor de partidas…');
        let c;
        try { c = await connect(url, { clientId: 'cs_' + myId, will }); } catch (_) { continue; }
        reached = true;
        client = c;
        h.onStatus && h.onStatus('Buscando la partida ' + code + '…');
        // ¿existe la partida en este servidor? (el anfitrión deja una marca guardada)
        const found = await new Promise((resolve) => {
          const t = setTimeout(() => resolve(false), 4000);
          c.on('message', async (topic, payload) => {
            if (topic !== base + '/meta') return;
            const m = await open(payload);
            if (m && m.t === 'meta') { clearTimeout(t); resolve(true); }
          });
          c.subscribe([base + '/meta', base + '/a'], { qos: 1 });
        });
        if (found) break;
        c.end(true); client = null;
      }
      if (!client) throw Object.assign(new Error(reached ? 'nogame' : 'server'), { kind: reached ? 'nogame' : 'server' });
      keepAlive(client);
      let hostSeen = Date.now(), lostSent = false;
      client.on('message', async (topic, payload) => {
        if (topic === base + '/meta') {
          if (payload.length === 0 && !lostSent) { lostSent = true; h.onLost(); }   // el anfitrión se ha ido
          return;
        }
        if (topic !== base + '/a') return;
        const m = await open(payload);
        if (!m) return;
        hostSeen = Date.now();
        if (m.t === 'ping') return;
        h.onMsg(m);
      });
      client.on('connect', () => client.subscribe([base + '/meta', base + '/a'], { qos: 1 }));
      every(PING_MS, () => pub(base + '/h', { from: myId, msg: { t: 'ping' } }));
      every(3000, () => { if (!lostSent && Date.now() - hostSeen > LOST_MS) { lostSent = true; h.onLost(); } });
      h.onStatus && h.onStatus('Partida encontrada. Entrando…');
      return myId;
    },

    toHost(msg) { return pub(base + '/h', { from: myId, msg }); },
    toAll(msg) { return pub(base + '/a', msg); },

    close() {
      timers.forEach(clearInterval); timers = [];
      if (!client) return;
      const c = client;
      // despedida limpia: el anfitrión borra la partida; el jugador avisa de que se va
      const done = () => setTimeout(() => c.end(true), 300);
      if (isHost) c.publish(base + '/meta', new Uint8Array(0), { retain: true, qos: 1 }, done);
      else seal({ from: myId, msg: { t: 'bye' } }).then((p) => c.publish(base + '/h', p, { qos: 1 }, done));
      client = null;
    },
  };
})();
