// rtdb.js — a minimal Firebase Realtime Database client (v1.2.0): REST + server-sent events
// over `fetch`. No SDK, no dependency, no login. Imports only the pure SSE parser.
//
// ⚠️ THIS MODULE TALKS TO THE DATABASE WITH THE PAGE'S OWN `fetch` AND NOTHING ELSE.
// It must never route through platform.httpRequest / httpGetText and friends: those fall
// back to PUBLIC CORS PROXIES (corsproxy.io, allorigins) when a direct request fails, and a
// family's control channel — even end-to-end encrypted — has no business transiting a
// third party's server. The invariants suite pins that this file imports nothing from
// platform.js and names no proxy.
//
// WHAT IS SENT: an opaque mailbox address in the URL path and sealed envelopes in the body.
// No cookie, no credential, no referrer, no identifier of the user or the device beyond the
// random ids the envelopes are filed under.
//
// NOTHING HERE THROWS. Every call resolves to a result object; `status: 0` means the
// request never produced an HTTP answer (offline, DNS, timeout, a refused CORS preflight).

import { createSseParser, SEND_TIMEOUT_MS, STREAM_STALE_MS } from './remotelogic.js';

/** How long a stream may take to produce its response HEADERS before we give up on it. */
export const STREAM_CONNECT_MS = 15 * 1000;

/**
 * The most a single response body may weigh. A mailbox is writable by anyone who knows its
 * address, so "read the whole answer" is "download whatever a stranger left there" — on a
 * child's tablet, into memory, again on every poll. Past the ceiling the read is abandoned
 * and the call answers 'overflow'; the caller decides what a flooded node deserves.
 */
export const MAX_BODY_BYTES = 2 * 1024 * 1024;

/** After a write TIMED OUT on one route, how long before the other route is tried again. */
export const ALT_ROUTE_PROBE_MS = 60 * 1000;

/**
 * Normalize the configured database URL, or '' when it is not usable.
 * https only — except a loopback http URL, which is the dev emulator (npm run serve).
 * A URL carrying credentials, a query or a fragment is refused rather than "cleaned":
 * silently dropping part of a configured address hides a mistake.
 */
export function normalizeDbUrl(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (!s) return '';
  let u;
  try { u = new URL(s); } catch { return ''; }
  const loopback = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) return '';
  if (u.username || u.password || u.search || u.hash) return '';
  s = u.origin + u.pathname.replace(/\/+$/, '');
  return s.endsWith('.json') ? '' : s;
}

/**
 * What a TYPED database address asks for → { ok, url }.
 * A blank field is a request too — "back to the database the build ships with" (url '') —
 * and blank means nothing OR only spaces: a field hands over what was typed AS typed. An
 * `<input type=url>` strips the spaces of a value set by SCRIPT, never of one a person
 * typed (measured in Chromium), so a field cleared down to one stray space arrives here
 * as that space, and must not be answered "not a usable address".
 * Anything that is neither blank nor a usable address is refused and changes nothing —
 * and so is a value that is not text at all: nothing is cleared for the family by accident.
 */
export function typedDbUrl(raw) {
  if (typeof raw !== 'string') return { ok: false, url: '' };
  const text = raw.trim();
  if (!text) return { ok: true, url: '' };
  const url = normalizeDbUrl(text);
  return { ok: !!url, url };
}

export function createRtdb({
  baseUrl,
  fetchImpl = (...a) => globalThis.fetch(...a),
  now = () => Date.now(),
  setTimeoutImpl = (fn, ms) => setTimeout(fn, ms),
  clearTimeoutImpl = (id) => clearTimeout(id)
} = {}) {
  const base = normalizeDbUrl(baseUrl);

  /**
   * How writes travel. 'native' = the real PUT / PATCH / DELETE (a CORS-preflighted
   * request). 'override' = POST with `?x-http-method-override=<METHOD>`, the database's own
   * documented alternative — a "simple" request with no preflight at all.
   *
   * Native is tried first; if it dies at the NETWORK layer while the override gets an HTTP
   * answer, the override becomes the route for the rest of the session. A preflight that a
   * WebView or a filtering network refuses looks exactly like "offline" from JavaScript, so
   * without this a write could be impossible on a device where reads work — and the only
   * symptom would be "commands never arrive".
   *
   * A preflight can also be SWALLOWED instead of refused (a filter that drops OPTIONS on the
   * floor): that is a 'timeout', not a 'network' error, and it gets the same second chance
   * — see write().
   */
  let writeRoute = 'native';
  /** When the other route was last tried after a timeout (null = never). */
  let altProbeAt = null;

  function urlFor(path, query = null) {
    const p = String(path || '').split('/').filter(Boolean).map(encodeURIComponent).join('/');
    let q = '';
    if (query) {
      const parts = Object.entries(query).map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
      if (parts.length) q = '?' + parts.join('&');
    }
    return `${base}/${p}.json${q}`;
  }

  /**
   * The response body as text — or null once it passes `max` bytes (the rest is not read).
   * Read as a stream where the platform has one, so a flood costs `max` bytes and not its
   * own size; the fallback can only judge after the fact.
   */
  async function readCapped(res, max) {
    const body = res.body;
    if (!body || typeof body.getReader !== 'function') {
      const all = await res.text();
      return all.length > max ? null : all;
    }
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let out = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        try { await reader.cancel(); } catch { /* already gone */ }
        return null;
      }
      out += decoder.decode(value, { stream: true });
    }
    return out + decoder.decode();
  }

  /**
   * One HTTP call → { ok, status, data, error }.
   * error: null | 'network' | 'timeout' | 'http' | 'parse' | 'overflow' | 'unconfigured' | 'bad'
   *
   * The body is sent as a bare string with NO Content-Type header: `fetch` labels it
   * text/plain, which the database parses as JSON regardless, and which keeps the request
   * inside the CORS safelist (no custom header ever rides along).
   */
  async function request(method, path, body, { timeoutMs = SEND_TIMEOUT_MS, query = null, maxBytes = MAX_BODY_BYTES } = {}) {
    if (!base) return { ok: false, status: 0, data: null, error: 'unconfigured' };
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeoutImpl(() => { timedOut = true; try { ctl.abort(); } catch { /* ignore */ } }, timeoutMs);
    try {
      const init = {
        method, signal: ctl.signal, cache: 'no-store', credentials: 'omit',
        redirect: 'follow', referrerPolicy: 'no-referrer'
      };
      if (body !== undefined) init.body = JSON.stringify(body);
      const res = await fetchImpl(urlFor(path, query), init);
      const text = await readCapped(res, maxBytes);
      // an answer too large to be anything of ours: NOT "an empty node", and not parsed
      if (text === null) return { ok: false, status: res.status, data: null, error: 'overflow' };
      let data = null;
      if (text) {
        try { data = JSON.parse(text); } catch {
          // a 200 that is not JSON is an interception (captive portal, a proxy's HTML) —
          // never "an empty node" (the interpretDriveDoc rule)
          return { ok: false, status: res.status, data: null, error: res.ok ? 'parse' : 'http' };
        }
      }
      return { ok: res.ok, status: res.status, data, error: res.ok ? null : 'http' };
    } catch {
      return { ok: false, status: 0, data: null, error: timedOut ? 'timeout' : 'network' };
    } finally {
      clearTimeoutImpl(timer);
    }
  }

  function viaRoute(route, method, path, body, opts) {
    if (route === 'native') return request(method, path, body, opts);
    const query = { ...(opts.query || {}), 'x-http-method-override': method };
    // a bodiless POST is still a simple request; DELETE carries nothing
    return request('POST', path, method === 'DELETE' ? undefined : body, { ...opts, query });
  }

  /**
   * A write. `echo: false` (the default) asks the server NOT to send the written value back
   * (`print=silent` → 204): the echo of every status envelope would otherwise be billed
   * against the free tier's download quota for nothing.
   */
  async function write(method, path, body, { timeoutMs, echo = false, onAttempt = null } = {}) {
    // ⚠️ THIS CLIENT NEVER WRITES AT THE DATABASE ROOT. An empty path would address the whole
    // database — a DELETE there erases every family's mailbox on a project whose rules were
    // left open. A caller's bug (a path helper that answered null) must end HERE, as an
    // error, and not as a request.
    if (!String(path || '').split('/').filter(Boolean).length) return { ok: false, status: 0, data: null, error: 'bad' };
    const opts = { query: !echo && method !== 'DELETE' ? { print: 'silent' } : null };
    if (timeoutMs !== undefined) opts.timeoutMs = timeoutMs;
    const first = writeRoute;
    if (onAttempt) onAttempt();
    const a = await viaRoute(first, method, path, body, opts);
    // an HTTP answer — a refusal included — is an answer: retrying it another way would be
    // a second, pointless write
    if (a.status > 0 || (a.error !== 'network' && a.error !== 'timeout')) return a;
    if (a.error === 'timeout') {
      // ⚠️ A TIMEOUT GETS THE OTHER ROUTE TOO, BUT RARELY. A swallowed preflight never
      // answers, so without this the override was never tried on exactly the networks it
      // exists for: every write hung for its whole timeout, for ever, while reads worked.
      // Rarely, because a timeout costs its whole wait: on a network that is simply dead,
      // trying both routes on every write would double every "not sent". (Every write here
      // is a PUT, a PATCH or a DELETE of a whole value — sending one twice changes nothing.)
      const t = now();
      if (altProbeAt !== null && t >= altProbeAt && t - altProbeAt < ALT_ROUTE_PROBE_MS) return a;
      altProbeAt = t;
    }
    const second = first === 'native' ? 'override' : 'native';
    if (onAttempt) onAttempt();
    const b = await viaRoute(second, method, path, body, opts);
    if (b.status > 0) { writeRoute = second; return b; }
    return a;
  }

  const get = (path, opts) => request('GET', path, undefined, opts);
  const put = (path, value, opts) => write('PUT', path, value, opts);
  const patch = (path, value, opts) => write('PATCH', path, value, opts);
  const remove = (path, opts) => write('DELETE', path, undefined, opts);

  /**
   * Measure the SERVER's clock: write the server-timestamp placeholder to a scratch node
   * and read what it became. → { ok, serverTime, offset, rtt } where
   * `offset = serverTime − localTime`, taken against the midpoint of the round trip.
   *
   * Every freshness decision in this feature compares stamps on the server's clock, so a
   * tablet whose own clock is hours off still agrees with the phone that commands it.
   * The docs do not say whether the write's echo carries the resolved number, so both
   * answers are handled: a numeric echo is used as is, anything else costs one read.
   *
   * The number read back cannot be forged by someone who merely knows the mailbox address:
   * the database rules accept at that node only a value equal to the server's own clock at
   * the moment of the write (firebase/database.rules.json, `now`).
   */
  async function serverTime(path, opts = {}) {
    // the round trip is timed from the attempt that ANSWERED: when the first route hung for
    // its whole timeout, those seconds are not part of the trip the stamp was taken in
    let t0 = null;
    const w = await write('PUT', path, { '.sv': 'timestamp' }, { ...opts, echo: true, onAttempt: () => { t0 = now(); } });
    const t1 = now();
    if (!w.ok || t0 === null) return { ok: false, status: w.status, error: w.error };
    let ts = typeof w.data === 'number' && Number.isFinite(w.data) ? w.data : null;
    if (ts === null) {
      const r = await get(path, opts);
      if (!r.ok) return { ok: false, status: r.status, error: r.error };
      ts = typeof r.data === 'number' && Number.isFinite(r.data) ? r.data : null;
    }
    if (ts === null) return { ok: false, status: 200, error: 'parse' };
    // the stamp was taken while the WRITE was in flight — between t0 and t1 either way
    return { ok: true, serverTime: ts, offset: Math.round(ts - (t0 + t1) / 2), rtt: t1 - t0 };
  }

  /**
   * Subscribe to a node. `onEvent(kind, path, data)` receives 'put' / 'patch' exactly as the
   * database sends them (the first is always a put of the whole node at "/"); feed them to
   * remotelogic.applyDbEvent. `onClose({ reason, status, opened, beats })` fires ONCE when
   * the stream ends for any reason other than our own close():
   *   'http'        refused with a status (401 = the rules deny; other = try polling)
   *   'not-stream'  a 200 that is not an event stream (an interception, or no streaming)
   *   'ended'       the server closed it
   *   'cancelled'   the server revoked the listen (rules changed under us)
   *   'stale'       nothing arrived — not even a keep-alive — for `staleMs`
   *   'timeout'     no response headers within STREAM_CONNECT_MS
   *   'network'     the connection failed or dropped
   *   'overflow'    a frame that never ended
   * `opened` says whether the stream ever delivered an event; `beats` counts keep-alives
   * (the caller widens `staleMs` for a server whose keep-alives turn out to be sparse).
   * The caller owns reconnecting, backoff and the fall-back to polling.
   */
  function stream(path, { onEvent, onOpen = null, onClose = null, staleMs = STREAM_STALE_MS } = {}) {
    const ctl = new AbortController();
    let done = false;
    let opened = false;
    let beats = 0;
    let staleTimer = null;
    let connectTimer = null;
    const clearTimers = () => {
      if (staleTimer !== null) { clearTimeoutImpl(staleTimer); staleTimer = null; }
      if (connectTimer !== null) { clearTimeoutImpl(connectTimer); connectTimer = null; }
    };
    const finish = (reason, status = 0) => {
      if (done) return;
      done = true;
      clearTimers();
      try { ctl.abort(); } catch { /* ignore */ }
      if (onClose) { try { onClose({ reason, status, opened, beats }); } catch { /* a listener must not break the transport */ } }
    };
    const armStale = () => {
      if (staleTimer !== null) clearTimeoutImpl(staleTimer);
      staleTimer = setTimeoutImpl(() => finish('stale'), staleMs);
    };

    (async () => {
      if (!base) { finish('http', 0); return; }
      try {
        connectTimer = setTimeoutImpl(() => finish('timeout'), STREAM_CONNECT_MS);
        const res = await fetchImpl(urlFor(path), {
          method: 'GET', headers: { Accept: 'text/event-stream' }, signal: ctl.signal,
          cache: 'no-store', credentials: 'omit', redirect: 'follow', referrerPolicy: 'no-referrer'
        });
        if (done) return;
        if (connectTimer !== null) { clearTimeoutImpl(connectTimer); connectTimer = null; }
        if (!res.ok) { finish('http', res.status); return; }
        const type = (res.headers && res.headers.get && res.headers.get('content-type')) || '';
        if (!type.includes('text/event-stream') || !res.body) { finish('not-stream', res.status); return; }
        armStale();
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        const parser = createSseParser();
        for (;;) {
          const { value, done: ended } = await reader.read();
          if (done) return;
          if (ended) { finish('ended', 200); return; }
          armStale(); // ANY bytes — a keep-alive included — prove the connection is alive
          for (const ev of parser.push(decoder.decode(value, { stream: true }))) {
            if (done) return;
            if (ev.event === 'keep-alive') { beats++; continue; }
            if (ev.event === 'cancel' || ev.event === 'auth_revoked') { finish('cancelled', 200); return; }
            if (ev.event === 'error') { finish('overflow', 200); return; }
            if (ev.event !== 'put' && ev.event !== 'patch') continue;
            let msg = null;
            try { msg = JSON.parse(ev.data); } catch { continue; }
            if (!msg || typeof msg !== 'object') continue;
            if (!opened) {
              opened = true;
              if (onOpen) { try { onOpen(); } catch { /* ignore */ } }
            }
            try { onEvent(ev.event, msg.path, msg.data); } catch { /* a listener must not kill the stream */ }
          }
        }
      } catch {
        finish('network');
      }
    })();

    return {
      /** Our own close: silent (no onClose), idempotent, releases the connection at once. */
      close() {
        if (done) return;
        done = true;
        clearTimers();
        try { ctl.abort(); } catch { /* ignore */ }
      }
    };
  }

  return {
    configured: !!base, baseUrl: base, urlFor, get, put, patch, remove, serverTime, stream,
    /** 'native' | 'override' — which write route this session settled on (diagnostics). */
    writeRoute: () => writeRoute
  };
}
