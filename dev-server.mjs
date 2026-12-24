// dev-server.mjs — local dev server for browser testing ONLY.
// - Serves www/ with `Cache-Control: no-store` so you always get the latest code (no stale modules).
// - Provides a same-origin `/__proxy?url=` endpoint that fetches remote lists server-side, so the
//   browser never hits a CORS wall when loading a Google Sheet / Drive file.
// - Mounts an in-memory stand-in for the Firebase Realtime Database under `/__rtdb`
//   (tools/fake-rtdb.mjs, v1.2.0), so remote control can be exercised end to end with no
//   Firebase project: point the app at `http://localhost:5173/__rtdb` (parent screen →
//   שליטה מרחוק → כתובת מסד הנתונים). It enforces the SAME rules as
//   firebase/database.rules.json, holds nothing on disk and forgets everything on restart.
// The installed Android app NEVER uses this — it fetches natively via CapacitorHttp.
//
// Hardening: binds to 127.0.0.1 only (not reachable from the LAN), the proxy refuses private/loopback
// targets (no SSRF to internal services), and static paths can't escape www/.
//
// Run: `npm run serve`  (or `node dev-server.mjs`). Needs Node 18+ (global fetch). Then open
// http://localhost:5173
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeRtdb, asHttpHandler } from './tools/fake-rtdb.mjs';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), 'www');
const PORT = process.env.PORT || 5173;
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json'
};

// Block SSRF to internal targets even if the proxy is somehow reached.
function isBlockedHost(h) {
  if (!h) return true;
  h = h.toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.0\.0\.0|::1|\[::1\])/.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  return false;
}

// One database per server process — two browser tabs (a "phone" and a "tablet") meet in it.
const rtdbEmulator = asHttpHandler(createFakeRtdb(), { prefix: '/__rtdb' });

const server = createServer(async (req, res) => {
  try {
    // the emulator answers (and streams) by itself; true = the request was its own
    if (rtdbEmulator(req, res)) return;
    const u = new URL(req.url, 'http://localhost');

    // Same-origin proxy for remote lists (dev only). GET passes through as before;
    // POST (v1.0.33, the keyless YouTube search) forwards the JSON body and ONLY the
    // Content-Type header — never cookies or authorization, so this stays a dumb
    // fetcher and can't become a credential relay. Body capped at 1MB.
    if (u.pathname === '/__proxy') {
      const target = u.searchParams.get('url');
      if (!target || !/^https?:\/\//i.test(target)) { res.writeHead(400); return res.end('bad url'); }
      let host = '';
      try { host = new URL(target).hostname; } catch { res.writeHead(400); return res.end('bad url'); }
      if (isBlockedHost(host)) { res.writeHead(403); return res.end('blocked host'); }
      // NOTE (accepted limitation, dev-only): `redirect:'follow'` re-checks nothing,
      // so an upstream redirect could point back at a private host. The server binds
      // 127.0.0.1 and exists only for `npm run serve`; legit flows (Google exports)
      // NEED redirects, so we keep follow rather than hand-rolling a re-check loop.
      const init = { redirect: 'follow' };
      if (req.method === 'POST') {
        const chunks = [];
        let size = 0;
        // Drain-and-discard past the cap instead of req.destroy(): destroying the
        // socket kills the RESPONSE too, so the 413 below never reached the client
        // (review-caught — the branch was dead code as written).
        const tooBig = await new Promise((resolve, reject) => {
          req.on('data', (c) => {
            size += c.length;
            if (size <= 1024 * 1024) chunks.push(c);
          });
          req.on('end', () => resolve(size > 1024 * 1024));
          req.on('error', reject);
        });
        if (tooBig) { res.writeHead(413); return res.end('body too large'); }
        init.method = 'POST';
        init.headers = { 'content-type': req.headers['content-type'] || 'application/json' };
        init.body = Buffer.concat(chunks);
      }
      const upstream = await fetch(target, init);
      const body = Buffer.from(await upstream.arrayBuffer());
      res.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') || 'text/plain; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store'
      });
      return res.end(body);
    }

    // Static files from www/ (path cannot escape ROOT).
    let p = decodeURIComponent(u.pathname);
    if (p === '/' || p === '') p = '/index.html';
    const filePath = normalize(join(ROOT, p));
    if (filePath !== ROOT && !filePath.startsWith(ROOT + sep)) { res.writeHead(403); return res.end('forbidden'); }
    const data = await readFile(filePath);
    res.writeHead(200, {
      'Content-Type': TYPES[extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-store'
    });
    res.end(data);
  } catch (e) {
    res.writeHead(e && e.code === 'ENOENT' ? 404 : 500);
    res.end(String((e && e.message) || e));
  }
});

// Fail loudly if the port is taken — never silently switch ports, so the address stays fixed.
server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.error(`\n✗ Port ${PORT} is already in use. Stop the other process (or run: PORT=xxxx npm run serve).`);
    process.exit(1);
  }
  throw e;
});
// Bind to localhost only (not 0.0.0.0) so the dev server + proxy aren't exposed on the network.
server.listen(PORT, '127.0.0.1', () => console.log(`kids-player dev server → http://localhost:${PORT}`));
