// HTTP (static client + three.js) and WebSocket entry point.
//   /            -> redirects to a fresh session /s/<id>
//   /s/<id>      -> the client; everyone opening the same URL shares a world
//   /ws?s=<id>   -> realtime connection
//   /assets/...  -> cached free library assets (see assets.js)
//   POST /api/sessions/<id>/tools -> apply assistant tool calls directly (this machine only)

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { getSession, openSession, sessionStats } from './session.js';
import { handleAssetRequest } from './assets.js';
import { runTool } from './builder.js';
import { searchAssets, assetThumb } from './assets.js';
import { libraryFor } from './library.js';
import { POOLS, adultAssetPath, isAdultAsset } from './curated.js';
import { handleAnimRequest } from './anims.js';
import { sendFile, sendBody, fileHash, precompress, IMMUTABLE, REVALIDATE } from './http-cache.js';
import { DEV_ADULT } from './adult.js';
import { clientCharacterJson } from './characters.js';

const PORT = Number(process.env.PORT) || 8080;
const ROOT = path.resolve('public');
const THREE = path.resolve('node_modules', 'three');
const RAPIER = path.resolve('node_modules', '@dimforge', 'rapier3d-compat', 'dist'); // physics (WASM inlined)
const SESSION_ID = /^[a-z0-9-]{1,40}$/;
// Vendor files are served under versioned paths (/vendor/three@0.187.0/...), so browsers keep them
// for good and a reload asks for nothing; an upgrade changes the path.
const version = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;
const VENDOR = {
  three: { dir: THREE, version: version(THREE) },
  rapier: { dir: RAPIER, version: version(path.dirname(RAPIER)) },
};
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.mjs': 'text/javascript; charset=utf-8',
};

// The script sandbox worker (public/js/script-worker.js) runs code the assistant wrote. A worker
// loaded from a URL takes its Content-Security-Policy from its own response: this one may evaluate
// code and nothing else, so scripts cannot fetch, open sockets or import anything.
const SANDBOX_CSP = "default-src 'none'; script-src 'unsafe-eval'; connect-src 'none'; worker-src 'none'";

/**
 * A file under `base` (404 if the path would leave it). Revalidated by ETag unless `cache` says
 * otherwise; compressed copies come from http-cache.js.
 */
function serveFile(req, res, base, rel, cache = REVALIDATE) {
  const file = path.resolve(base, '.' + path.posix.normalize('/' + rel));
  if (!file.startsWith(base + path.sep)) return notFound(res);
  const sandbox = base === ROOT && path.basename(file) === 'script-worker.js';
  return sendFile(req, res, file, { type: MIME[path.extname(file)] ?? 'application/octet-stream', cache, headers: sandbox ? { 'Content-Security-Policy': SANDBOX_CSP } : {} }).catch((err) => {
    console.warn('[http]', rel, err.message);
    if (res.headersSent) res.destroy();
    else notFound(res);
  });
}

/** App files asked for with ?v=<content hash> (see pageHtml) are immutable while the hash matches. */
function serveApp(req, res, rel, v) {
  const file = path.resolve(ROOT, '.' + path.posix.normalize('/' + rel));
  return serveFile(req, res, ROOT, rel, v && v === fileHash(file) ? IMMUTABLE : REVALIDATE);
}

// ---- the page ---------------------------------------------------------------
//
// index.html is sent with every app module pinned to its content hash: the import map maps
// "/js/<file>.js" to "/js/<file>.js?v=<hash>" (and the vendor paths to their versioned ones), so a
// reload takes every module from the browser cache without asking, and an edited module is fetched
// again because its hash changed. Static imports of main.js are listed as modulepreload links, so
// a first visit fetches the whole module graph at once instead of one import level at a time.

const STATIC_IMPORT = /(?:^|[;\n}])\s*import\s+(?:[\w*{}\s,$]+\s+from\s+)?['"]([^'"]+)['"]/g;
let page = null; // { stamp, html }

function appModules() {
  const dir = path.join(ROOT, 'js');
  return fs.readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => ({ url: `/js/${f}`, file: path.join(dir, f) }));
}

/** The file behind a module URL of the page (/js/... or /vendor/<name>@<version>/...), or null. */
function moduleFile(url) {
  const v = url.match(/^\/vendor\/(three|rapier)@[^/]+\/(.*)$/);
  if (v) return path.join(VENDOR[v[1]].dir, v[2]);
  return url.startsWith('/js/') ? path.join(ROOT, url) : null;
}

/** Static import graph of an entry module (dynamic import() is left out): module URLs, dependencies first. */
const graphCache = new Map(); // url -> { stamp, deps }
function staticGraph(map, entry = '/js/main.js') {
  const seen = new Set();
  const out = [];
  const resolve = (spec, from) => {
    if (spec.startsWith('./') || spec.startsWith('../')) return path.posix.join(path.posix.dirname(from), spec);
    if (map[spec]) return map[spec];
    const prefix = Object.keys(map).find((k) => k.endsWith('/') && spec.startsWith(k));
    return prefix ? map[prefix] + spec.slice(prefix.length) : null;
  };
  const deps = (url) => {
    const file = moduleFile(url);
    if (!file) return [];
    const stamp = fileHash(file);
    const hit = graphCache.get(url);
    if (hit?.stamp === stamp) return hit.deps;
    let src = '';
    try {
      src = fs.readFileSync(file, 'utf8');
    } catch {}
    const list = [...src.matchAll(STATIC_IMPORT)].map((m) => m[1]);
    graphCache.set(url, { stamp, deps: list });
    return list;
  };
  const visit = (url) => {
    if (!url || seen.has(url)) return;
    seen.add(url);
    for (const spec of deps(url)) visit(resolve(spec, url));
    out.push(url);
  };
  visit(entry);
  return out;
}

function pageHtml() {
  const html0 = path.join(ROOT, 'index.html');
  const mods = appModules();
  const css = path.join(ROOT, 'css', 'style.css');
  const stamp = [html0, css, ...mods.map((m) => m.file)].map((f) => fileHash(f)).join(',');
  if (page?.stamp === stamp) return page.html;
  let html = fs.readFileSync(html0, 'utf8');
  const v = (url, file) => `${url}?v=${fileHash(file)}`;
  html = html.replace(/<script type="importmap">([\s\S]*?)<\/script>/, (all, json) => {
    let map;
    try {
      map = JSON.parse(json);
    } catch {
      return all;
    }
    const imports = {};
    for (const [k, target] of Object.entries(map.imports ?? {})) {
      imports[k] = target.replace(/^\/vendor\/(three|rapier)\//, (s, name) => `/vendor/${name}@${VENDOR[name].version}/`);
    }
    for (const m of mods) imports[m.url] = v(m.url, m.file);
    map.imports = imports;
    const graph = staticGraph(imports);
    const preload = graph.map((u) => `<link rel="modulepreload" href="${imports[u] ?? u}" />`).join('\n  ');
    // With the WebGPU renderer (gpu.js: ?renderer=, else the saved choice, else WebGPU) main.js
    // imports three's WebGPU build and post-gpu.js as it starts: fetch those with the rest too.
    const seen = new Set(graph);
    const gpu = [imports['three/webgpu'], imports['three/tsl'], ...[...staticGraph(imports, '/js/post-gpu.js'), imports['three/addons/'] + 'objects/SkyMesh.js'].filter((u) => !seen.has(u)).map((u) => imports[u] ?? u)];
    const gpuPreload = `<script>(() => { const p = new URLSearchParams(location.search).get('renderer'); if ((p ?? localStorage.getItem('world.renderer') ?? 'webgpu') !== 'webgpu') return; for (const href of ${JSON.stringify([...new Set(gpu)])}) document.head.append(Object.assign(document.createElement('link'), { rel: 'modulepreload', href })); })();</script>`;
    return `<script type="importmap">\n${JSON.stringify(map, null, 1)}\n  </script>\n  ${preload}\n  ${gpuPreload}`;
  });
  html = html.replace('href="/css/style.css"', `href="${v('/css/style.css', css)}"`);
  // Dev mode (npm run start:dev, WORLD_DEV_ADULT=1; adult.js): the page says so, for dev-only client
  // features (soft.js soft tissue). Decided once at startup like the rest of dev mode.
  if (DEV_ADULT) html = html.replace(/<html(\s|>)/, '<html data-dev="1"$1');
  html = html.replace('src="/js/main.js"', `src="${v('/js/main.js', path.join(ROOT, 'js', 'main.js'))}"`);
  page = { stamp, html };
  return html;
}

/** /vendor/<name>@<version>/<file>: immutable when the version is the installed one. */
function serveVendor(req, res, p) {
  const m = p.match(/^\/vendor\/(three|rapier)(@[^/]+)?\/(.*)$/);
  if (!m) return notFound(res);
  const { dir, version: installed } = VENDOR[m[1]];
  const pinned = m[2] && m[2].slice(1) === installed;
  return serveFile(req, res, dir, m[3], pinned ? IMMUTABLE : REVALIDATE);
}

function notFound(res) {
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found');
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = decodeURIComponent(url.pathname);
  if (p === '/') {
    res.writeHead(302, { Location: `/s/${randomBytes(4).toString('hex')}` });
    return res.end();
  }
  if (p.startsWith('/s/')) {
    if (!SESSION_ID.test(p.slice(3))) return notFound(res);
    try {
      return sendBody(req, res, pageHtml(), { type: MIME['.html'] });
    } catch (err) {
      console.warn('[http] page', err.message);
      return serveFile(req, res, ROOT, 'index.html');
    }
  }
  if (p === '/favicon.ico') return res.writeHead(204, { 'Cache-Control': 'public, max-age=86400' }).end();
  if (p === '/api/sessions') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(sessionStats()));
  }
  if (p.startsWith('/vendor/')) return serveVendor(req, res, p);
  if (p.startsWith('/assets/')) {
    // Without WORLD_DEV_ADULT=1 (adult.js): adult models' files are not served (404, before any
    // cached or compressed copy is looked at), and the face data goes out without the mature presets.
    if (!DEV_ADULT && adultAssetPath(p)) return notFound(res);
    const safe = DEV_ADULT ? null : clientCharacterJson(p);
    if (safe) return sendBody(req, res, safe, { type: MIME['.json'], cache: REVALIDATE });
    return handleAssetRequest(res, p, req, url.searchParams);
  }
  if (p === '/api/alternatives') return alternatives(res, url.searchParams);
  if (p.startsWith('/api/anims/')) return handleAnimRequest(res, url); // the animation registry (anims.js)
  const tools = p.match(/^\/api\/sessions\/([a-z0-9-]{1,40})\/tools$/);
  if (tools && req.method === 'POST') return applyTools(req, res, tools[1]);
  return serveApp(req, res, p.slice(1), url.searchParams.get('v'));
});

/**
 * Local build endpoint: lets tools on this machine (scripts, Claude Code) build into a
 * session with the same validated tool calls the assistant uses, without an API key.
 * Body: { "calls": [{ "name": "create_city", "input": {...} }, ...], "delay_ms": 600 }
 */
async function applyTools(req, res, sessionId) {
  const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  // Browsers attach Origin to cross-site requests, and a JSON content type forces a
  // preflight we never answer, so web pages cannot drive this endpoint.
  if (!local || req.headers.origin || !String(req.headers['content-type']).startsWith('application/json')) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    return res.end('local JSON requests only');
  }
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 2_000_000) return res.writeHead(413).end();
  }
  let calls, delay;
  try {
    ({ calls, delay_ms: delay = 600 } = JSON.parse(body));
    if (!Array.isArray(calls)) throw new Error('calls must be an array');
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    return res.end(String(err.message));
  }
  const session = getSession(sessionId);
  const results = [];
  for (const call of calls) {
    try {
      results.push({ name: call?.name, ...(await runTool(session, call?.name, call?.input, null)) });
    } catch (err) {
      results.push({ name: call?.name, content: `failed: ${err.message}`, is_error: true });
    }
    if (delay > 0) await new Promise((r) => setTimeout(r, Math.min(delay, 5000)));
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(results, null, 2));
}

/** Library models similar to something (focus mode). Kept items come first. */
async function alternatives(res, params) {
  const q = (params.get('q') ?? '').slice(0, 80);
  const kind = (params.get('kind') ?? '').slice(0, 40);
  try {
    const animated = params.get('animated') === '1' || kind === 'walker' || kind === 'dog';
    // Adult models only for a world (already open) whose creator switched mature content on.
    const sid = params.get('s') ?? '';
    const adult = SESSION_ID.test(sid) && !!openSession(sid)?.world?.mature;
    // A menu is waiting: online answers (Sketchfab can take 10-40 s) get about 2 s; what comes later is
    // kept on the server (searches, thumbnails) and shows the next time the list is asked for.
    const within = (p, ms, none) => Promise.race([p, new Promise((r) => setTimeout(() => r(none), ms))]);
    const [kept, found, curated] = await Promise.all([
      libraryFor(kind),
      q ? searchAssets(q, { source: 'all', limit: 12, animated, adult, wait: 2000 }) : [],
      Promise.all((POOLS[kind] ?? []).map(async (c) => ({ ...c, curated: true, thumb: await within(assetThumb(c.asset).catch(() => null), 1500, null) }))),
    ]);
    const seen = new Set();
    const list = [...kept.map((k) => ({ ...k, kept: true })), ...curated, ...found].filter((x) => x.asset && !seen.has(x.asset) && seen.add(x.asset) && (adult || !isAdultAsset(x.asset))); // kept ones too
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(list));
  } catch (err) {
    res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end(String(err.message));
  }
}

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  const id = url.searchParams.get('s') ?? '';
  if (!SESSION_ID.test(id)) return ws.close(1008, 'bad session id');
  const session = getSession(id);
  let player = null;
  // A browser on the machine that runs the server is its operator: it may always build.
  // Not when the request came through a proxy or tunnel (ngrok, cloudflared...), where
  // every remote player would otherwise look local.
  const addr = req.socket.remoteAddress ?? '';
  const proxied = ['x-forwarded-for', 'forwarded', 'x-real-ip', 'cf-connecting-ip'].some((h) => req.headers[h]);
  const local = !proxied && process.env.WORLD_LOCAL_ADMIN !== '0' && /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/.test(addr);

  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (!player) {
      if (msg?.t === 'hello') player = session.join(ws, msg.name, msg.cid, { local });
      return;
    }
    session.handle(player, msg);
  });
  ws.on('close', () => player && session.leave(player));
});

server.listen(PORT, () => {
  console.log(`World server on http://localhost:${PORT}  (model: ${process.env.WORLD_MODEL || 'claude-opus-5-5'}, effort: ${process.env.WORLD_EFFORT || 'per request'}${process.env.WORLD_FAST === '1' ? ', fast mode' : ''})`);
  setTimeout(warmCompression, 5000).unref();
});

/**
 * Compressed copies of the big files every visit needs (three.js, Rapier, the character data, the
 * app's modules), made in the background once per file version (kept in data/cache/http), so even
 * the first visitor after a change gets them small.
 */
function warmCompression() {
  const files = [];
  for (const f of ['three.module.js', 'three.core.js', 'three.webgpu.js', 'three.tsl.js']) files.push(path.join(THREE, 'build', f));
  files.push(path.join(RAPIER, 'rapier.mjs'));
  const chars = path.resolve('data', 'characters', 'mh');
  try {
    const index = JSON.parse(fs.readFileSync(path.join(chars, 'index.json'), 'utf8'));
    files.push(path.join(chars, 'index.json'));
    for (const k of ['body', 'targets', 'youngTargets', 'joints', 'modifiers', 'skins', 'expressions']) {
      if (typeof index[k] !== 'string') continue;
      files.push(path.join(chars, index[k]));
      if (index[k].endsWith('.json') && fs.existsSync(path.join(chars, index[k].replace(/\.json$/, '.bin')))) files.push(path.join(chars, index[k].replace(/\.json$/, '.bin')));
    }
  } catch {}
  try {
    for (const m of appModules()) files.push(m.file);
  } catch {}
  for (const f of files) precompress(f);
}
