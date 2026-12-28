// tools/fake-rtdb.mjs — an in-memory stand-in for the Firebase Realtime Database REST API.
// DEV AND TEST ONLY: never shipped (it lives outside www/), never reachable from the APK.
//
// WHY IT EXISTS (v1.2.0): the remote-control transport (www/js/rtdb.js) speaks REST +
// server-sent events to a database this repo's tests may never touch — the suite is "no
// network" by rule, and a real project would put a family's quota behind every test run.
// So the protocol the client depends on is reproduced here, from Firebase's public REST
// documentation, in ONE core used three ways:
//   - asFetch()        a fetch() that never opens a socket — node tests drive the REAL
//                      rtdb.js and the REAL engine against it;
//   - asHttpHandler()  mounted by dev-server.mjs under /__rtdb, so the app in a browser
//                      (npm run serve) can be exercised end to end with no Firebase project;
//   - the rules it enforces are the ones shipped in firebase/database.rules.json — a test
//     pins that the two agree, so "works against the emulator" cannot quietly diverge from
//     "allowed by the real rules".
//
// ⚠️ IT MODELS WHAT IS DOCUMENTED, NOT WHAT IS UNKNOWN. Keep-alive timing, the exact status
// of a refused stream and the server's behaviour at the free tier's connection cap are not
// in the public docs; they are knobs here (keepAliveMs, streamStatus) so tests can cover
// both sides, and they stay on the device checklist (docs/TESTING.md).

const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const segsOf = (p) => String(p || '').split('/').filter(Boolean);

// A KEY IS A STRING, AND ANY STRING. The database stores a child named `__proto__` or
// `constructor` like any other, so nothing here may assign `o[k] = v` (for `__proto__`
// that sets the object's PROTOTYPE and stores nothing) or ask `k in o` (true for every
// inherited name). Children are DEFINED, and looked up as own properties.
const put = (o, k, v) => Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });

/** The database's own normalization: null/empty objects do not exist, and an array IS an
 *  object whose keys are its indexes (it comes back as an array only when rendered). */
function clean(v) {
  if (v === undefined || v === null) return null;
  if (Array.isArray(v)) v = Object.fromEntries(v.map((x, i) => [String(i), x]));
  if (!isObj(v)) return v;
  const o = {};
  for (const [k, c] of Object.entries(v)) {
    const cc = clean(c);
    if (cc !== null) put(o, k, cc);
  }
  return Object.keys(o).length ? o : null;
}

function getAt(node, segs) {
  let n = node;
  for (const s of segs) {
    if (!isObj(n) || !hasOwn(n, s)) return null;
    n = n[s];
  }
  return n === undefined ? null : n;
}

function setAt(node, segs, value) {
  if (!segs.length) return clean(value);
  const base = isObj(node) ? { ...node } : {};
  const [h, ...rest] = segs;
  const child = setAt(hasOwn(base, h) ? base[h] : null, rest, value);
  if (child === null) delete base[h]; else put(base, h, child);
  return Object.keys(base).length ? base : null;
}

const INT_KEY = /^(0|[1-9]\d*)$/;

/**
 * How the database RENDERS what it stores: a node whose keys are all non-negative
 * integers, and dense enough (the largest is less than twice their number), comes back as
 * an ARRAY with nulls at the holes — on a read and in a stream event alike. A client that
 * expects "an object of children" gets an array the moment somebody names the children
 * 0, 1, 2 — which, in a database whose rules were left open, anybody can.
 */
function render(v) {
  if (!isObj(v)) return v;
  const keys = Object.keys(v);
  if (keys.length && keys.every((k) => INT_KEY.test(k))) {
    const max = Math.max(...keys.map(Number));
    if (max < 2 * keys.length) {
      const arr = new Array(max + 1).fill(null);
      for (const k of keys) arr[Number(k)] = render(v[k]);
      return arr;
    }
  }
  const o = {};
  for (const k of keys) put(o, k, render(v[k]));
  return o;
}

/** `{".sv":"timestamp"}` → the server clock, anywhere in a written value. */
function resolveServerValues(v, now) {
  if (isObj(v)) {
    const keys = Object.keys(v);
    if (keys.length === 1 && keys[0] === '.sv') return v['.sv'] === 'timestamp' ? now : null;
    const o = {};
    for (const k of keys) put(o, k, resolveServerValues(v[k], now));
    return o;
  }
  return v;
}

/* ---------------- the rules (mirrors firebase/database.rules.json) ---------------- */

export const FID_RE = /^[0-9a-f]{64}$/;
/**
 * WHAT A NODE MAY BE NAMED. The rules state it inside each leaf's `.validate` — one
 * condition per `$variable` on the leaf's path — and this is the same statement as data;
 * test/rtdb.test.mjs rebuilds the rule text from it, so the two cannot drift.
 * Why it is worth a rule: a mailbox anyone can write to must not be able to hold a child
 * called `0` (rendered as an array), `__proto__`, or a fifth "standing request" — and an
 * inbox whose only unbounded branch is `cmd/` is one a tablet can empty blind.
 */
export const KEY_RULES = Object.freeze({
  $dev: Object.freeze({ len: 20, re: /^d[0-9a-z]+$/ }),
  $cmd: Object.freeze({ len: 21, re: /^c[0-9a-z]+$/ }),
  $name: Object.freeze({ oneOf: Object.freeze(['lock', 'contain', 'volmax', 'dim', 'fx']) }),
  $session: Object.freeze({ len: 20, re: /^s[0-9a-z]+$/ }),
  $k: Object.freeze({ min: 8, max: 40, re: /^[a-z][0-9a-z]+$/ })
});

export function keyAllowed(kind, key) {
  const r = hasOwn(KEY_RULES, kind) ? KEY_RULES[kind] : null;
  if (!r || typeof key !== 'string') return false;
  if (r.oneOf) return r.oneOf.includes(key);
  if (r.len !== undefined && key.length !== r.len) return false;
  if (r.min !== undefined && key.length < r.min) return false;
  if (r.max !== undefined && key.length > r.max) return false;
  return r.re.test(key);
}

/** Where a sealed envelope ({n, c}) may live under f/<fid>, and the one bare number.
 *  A `$name` level admits any child the KEY_RULES entry of that name admits. */
export const SCHEMA = Object.freeze({
  pub: { dev: { $dev: 'ENV' }, stat: { $dev: 'ENV' }, ack: { $dev: { $cmd: 'ENV' } } },
  to: { $dev: { cmd: { $cmd: 'ENV' }, want: { $name: 'ENV' }, watch: 'ENV', clk: 'NOW' } },
  sig: { $session: { $k: 'ENV:BIG' } }
});

/** One level down: → { sub, named } — `named` is whether the rules admit DATA under a
 *  child of that name — or null where the rules say `"$other": { ".validate": false }`. */
function step(schema, key) {
  if (key[0] !== '$' && hasOwn(schema, key)) return { sub: schema[key], named: true };
  const wild = Object.keys(schema).find((k) => k[0] === '$');
  if (wild === undefined) return null;
  return { sub: schema[wild], named: keyAllowed(wild, key) };
}
export const ENV_MAX = 6000;
export const ENV_MAX_BIG = 24000;
/** The clock probe may only hold the server's own time (rules: `now` ± this). */
export const CLOCK_WINDOW_MS = 5000;

function isEnvelopeValue(v, max) {
  if (!isObj(v)) return false;
  const keys = Object.keys(v);
  return keys.length === 2 && typeof v.n === 'string' && v.n.length === 16
    && typeof v.c === 'string' && v.c.length <= max;
}

function validates(schema, value, nowMs) {
  if (value === null || value === undefined) return true; // .validate never runs on a delete
  if (schema === 'ENV') return isEnvelopeValue(value, ENV_MAX);
  if (schema === 'ENV:BIG') return isEnvelopeValue(value, ENV_MAX_BIG);
  if (schema === 'NOW') {
    return typeof value === 'number' && Number.isFinite(value)
      && value > nowMs - CLOCK_WINDOW_MS && value < nowMs + CLOCK_WINDOW_MS;
  }
  if (!isObj(schema) || !isObj(value)) return false;
  for (const [k, child] of Object.entries(value)) {
    const s = step(schema, k);
    if (!s) return false; // "$other": { ".validate": false }
    if (child === null || child === undefined) continue; // a child that is being deleted
    if (!s.named) return false; // the leaf's own .validate names every key on its path
    if (!validates(s.sub, child, nowMs)) return false;
  }
  return true;
}

/** May `value` be written at `segs` (relative to the database root)? */
export function writeAllowed(segs, value, nowMs = Date.now()) {
  if (segs[0] !== 'f' || !FID_RE.test(segs[1] || '')) return false;
  let schema = SCHEMA;
  let named = true;
  for (const s of segs.slice(2)) {
    if (!isObj(schema)) return false; // a write INSIDE an envelope: the client never does this
    const st = step(schema, s);
    if (!st) return false;
    if (!st.named) named = false;
    schema = st.sub;
  }
  // .validate never runs on a delete — so a node can be REMOVED whatever it is called
  // (which is how a device cleans up noise left in a database whose rules were once open)
  if (value === null || value === undefined) return true;
  return named && validates(schema, value, nowMs);
}

export function readAllowed(segs) {
  return segs[0] === 'f' && FID_RE.test(segs[1] || '');
}

/* ---------------- the core ---------------- */

const PUSH_CHARS = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';

export function createFakeRtdb({ now = Date.now, keepAliveMs = 30000, enforceRules = true } = {}) {
  let root = null;
  let pushSeq = 0;
  const streams = new Set();
  const log = [];

  const db = {
    /** Knobs a test may turn. */
    offline: false,        // every request fails at the network layer
    blockMethods: [],      // these HTTP methods fail at the network layer (a refused CORS preflight)
    hang: false,           // requests never answer (until the caller aborts)
    hangMethods: [],       // these HTTP methods never answer (a SWALLOWED CORS preflight)
    intercept: false,      // every request answers 200 text/html (a captive portal)
    streamStatus: 0,       // non-zero: refuse streams with this HTTP status (e.g. the connection cap)
    echoResolved: true,    // false: a PUT of {".sv":"timestamp"} echoes the placeholder, not the number
    failWrites: 0,         // fail the next N writes with HTTP 503
    log,
    dump: () => root,
    reset: () => { root = null; for (const s of [...streams]) s.end(); log.length = 0; },
    /** Emit a raw event on every open stream (keep-alive, cancel, …). */
    emit(event, data = null) { for (const s of [...streams]) s.send(event, data); },
    /** Write directly (a "server-side" change), still notifying open streams. */
    set(path, value) { apply('PUT', segsOf(path), value); },
    streamCount: () => streams.size,
    /** Cut every open stream, as a dropped connection would. */
    dropStreams() { for (const s of [...streams]) s.end(); },
    handle
  };

  function notify(method, segs, written) {
    for (const s of streams) {
      const S = s.segs;
      const under = S.length <= segs.length && S.every((x, i) => x === segs[i]);
      const above = segs.length < S.length && segs.every((x, i) => x === S[i]);
      if (under) {
        const rel = '/' + segs.slice(S.length).join('/');
        // (a patch keeps its nulls: a null child there MEANS "this child was deleted")
        const data = written === undefined || written === null ? null
          : method === 'PATCH' ? Object.fromEntries(Object.entries(written).map(([k, v]) => [k, render(clean(v))]))
            : render(clean(written));
        s.send(method === 'PATCH' ? 'patch' : 'put', { path: rel, data });
      } else if (above) {
        s.send('put', { path: '/', data: render(getAt(root, S)) });
      }
    }
  }

  function apply(method, segs, value) {
    if (method === 'PATCH') {
      for (const [k, v] of Object.entries(isObj(value) ? value : {})) root = setAt(root, segs.concat(segsOf(k)), v);
    } else {
      root = setAt(root, segs, value);
    }
    notify(method, segs, method === 'DELETE' ? null : value);
  }

  const json = (status, body, extra = {}) => ({
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'no-cache', ...extra },
    body: status === 204 ? '' : JSON.stringify(body === undefined ? null : body)
  });
  const denied = () => json(401, { error: 'Permission denied' });

  /**
   * One request → one response. A stream response carries `stream: (send, onEnd) => stop`
   * instead of a body; the transport wrapper owns the socket/ReadableStream.
   */
  function handle({ method = 'GET', url = '/', headers = {}, body = '' } = {}) {
    const u = new URL(url, 'http://fake');
    const h = {};
    for (const [k, v] of Object.entries(headers || {})) h[String(k).toLowerCase()] = String(v);
    let m = String(method).toUpperCase();
    const override = h['x-http-method-override'] || u.searchParams.get('x-http-method-override');
    if (m === 'POST' && override) m = String(override).toUpperCase();
    log.push({ method: m, wire: String(method).toUpperCase(), path: u.pathname, query: u.search, headers: h });

    if (m === 'OPTIONS') {
      return {
        status: 200,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, PUT, POST, PATCH, DELETE, OPTIONS',
          'access-control-allow-headers': h['access-control-request-headers'] || '*',
          'access-control-max-age': '3600'
        },
        body: ''
      };
    }
    if (!u.pathname.endsWith('.json')) return json(404, { error: 'append .json to your request URI to use the REST API' });
    const segs = segsOf(decodeURIComponent(u.pathname.slice(0, -'.json'.length)));

    if (m === 'GET') {
      if (enforceRules && !readAllowed(segs)) return denied();
      if ((h.accept || '').includes('text/event-stream')) {
        if (db.streamStatus) return json(db.streamStatus, { error: 'stream refused' });
        return {
          status: 200,
          headers: { 'content-type': 'text/event-stream', 'access-control-allow-origin': '*', 'cache-control': 'no-cache' },
          stream(send, onEnd) {
            const s = {
              segs,
              send: (event, data) => send(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
              end: () => { stop(); onEnd(); }
            };
            const ka = keepAliveMs > 0 ? setInterval(() => s.send('keep-alive', null), keepAliveMs) : null;
            if (ka && ka.unref) ka.unref();
            function stop() { if (ka) clearInterval(ka); streams.delete(s); }
            streams.add(s);
            s.send('put', { path: '/', data: render(getAt(root, segs)) });
            return stop;
          }
        };
      }
      const node = getAt(root, segs);
      if (u.searchParams.get('shallow') === 'true' && isObj(node)) {
        return json(200, Object.fromEntries(Object.keys(node).map((k) => [k, true])));
      }
      return json(200, render(node));
    }

    if (!['PUT', 'PATCH', 'POST', 'DELETE'].includes(m)) return json(405, { error: 'method not allowed' });
    if (db.failWrites > 0) { db.failWrites--; return json(503, { error: 'unavailable' }); }
    let value = null;
    if (m !== 'DELETE') {
      try { value = JSON.parse(body || 'null'); } catch { return json(400, { error: 'Invalid data; couldn\'t parse JSON object' }); }
    }
    const t = now();
    const resolved = resolveServerValues(value, t);
    const silent = u.searchParams.get('print') === 'silent';

    if (m === 'POST') {
      let id = '';
      for (let i = 7, n = t; i >= 0; i--, n = Math.floor(n / 64)) id = PUSH_CHARS[n % 64] + id;
      id += String(pushSeq++).padStart(12, '0');
      const target = segs.concat([id]);
      if (enforceRules && !writeAllowed(target, resolved, t)) return denied();
      apply('PUT', target, resolved);
      return json(200, { name: id });
    }
    if (m === 'PATCH') {
      if (!isObj(resolved)) return json(400, { error: 'Invalid data; couldn\'t parse JSON object' });
      if (enforceRules) {
        for (const [k, v] of Object.entries(resolved)) {
          if (!writeAllowed(segs.concat(segsOf(k)), v, t)) return denied();
        }
      }
      apply('PATCH', segs, resolved);
      return silent ? json(204) : json(200, db.echoResolved ? resolved : value);
    }
    if (enforceRules && !writeAllowed(segs, m === 'DELETE' ? null : resolved, t)) return denied();
    apply(m, segs, m === 'DELETE' ? null : resolved);
    if (silent) return json(204);
    return json(200, m === 'DELETE' ? null : (db.echoResolved ? resolved : value));
  }

  return db;
}

/* ---------------- transport wrappers ---------------- */

function abortError() {
  const e = new Error('The operation was aborted.');
  e.name = 'AbortError';
  return e;
}

/**
 * A `fetch` over the emulator — no sockets. Honours `init.signal` (so client timeouts and
 * stream closes behave as they do on a device) and `db.offline` (a network-layer failure
 * is a REJECTED fetch, exactly what a browser produces).
 */
export function asFetch(db, { baseUrl = 'https://fake.firebaseio.com' } = {}) {
  return async function fakeFetch(input, init = {}) {
    const url = String(input);
    const signal = init.signal || null;
    if (signal && signal.aborted) throw abortError();
    await Promise.resolve();
    const wireMethod = String(init.method || 'GET').toUpperCase();
    if (db.offline || db.blockMethods.includes(wireMethod)) throw new TypeError('Failed to fetch');
    if (!url.startsWith(baseUrl + '/')) throw new TypeError('Failed to fetch (unknown host): ' + url);
    if (db.hang || db.hangMethods.includes(wireMethod)) {
      return new Promise((_, reject) => {
        if (signal) signal.addEventListener('abort', () => reject(abortError()), { once: true });
      });
    }
    if (db.intercept) {
      return new Response('<html><body>Sign in to this network</body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
    }
    const headers = {};
    if (init.headers) {
      const src = init.headers instanceof Headers ? Object.fromEntries(init.headers.entries()) : init.headers;
      for (const [k, v] of Object.entries(src)) headers[k] = v;
    }
    const r = db.handle({ method: init.method || 'GET', url: url.slice(baseUrl.length), headers, body: init.body || '' });
    if (!r.stream) {
      return new Response(r.status === 204 ? null : r.body, { status: r.status, headers: r.headers });
    }
    let stop = null;
    const body = new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        let closed = false;
        const close = () => { if (closed) return; closed = true; try { controller.close(); } catch { /* already errored */ } };
        stop = r.stream((chunk) => { if (!closed) controller.enqueue(enc.encode(chunk)); }, close);
        if (signal) {
          signal.addEventListener('abort', () => {
            if (closed) return;
            closed = true;
            stop();
            try { controller.error(abortError()); } catch { /* already closed */ }
          }, { once: true });
        }
      },
      cancel() { if (stop) stop(); }
    });
    return new Response(body, { status: r.status, headers: r.headers });
  };
}

/**
 * Mount the emulator on a node http server: returns `(req, res) => boolean` (true = the
 * request was ours). dev-server.mjs serves it under /__rtdb — same origin as the app, so
 * a browser session needs no CORS at all, though the headers are sent anyway.
 */
export function asHttpHandler(db, { prefix = '/__rtdb' } = {}) {
  return function handler(req, res) {
    if (!req.url.startsWith(prefix + '/') && req.url !== prefix) return false;
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size <= 256 * 1024) chunks.push(c); });
    req.on('end', () => {
      if (size > 256 * 1024) { res.writeHead(413); res.end('too large'); return; }
      const r = db.handle({
        method: req.method, url: req.url.slice(prefix.length) || '/', headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8')
      });
      if (!r.stream) { res.writeHead(r.status, r.headers); res.end(r.body); return; }
      res.writeHead(r.status, { ...r.headers, connection: 'keep-alive' });
      const stop = r.stream((chunk) => { try { res.write(chunk); } catch { /* socket gone */ } }, () => { try { res.end(); } catch { /* gone */ } });
      // The RESPONSE's close, never the request's: since Node 16 an IncomingMessage emits
      // 'close' as soon as its (empty) body has been read — i.e. immediately — so a stream
      // hung on `req` was dropped from the emulator one tick after it opened. It delivered
      // its first event and then nothing, for ever: the app looked connected and no command
      // ever arrived. `res` closes when the client really goes away.
      res.on('close', stop);
    });
    return true;
  };
}
