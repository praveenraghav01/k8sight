import express from 'express';
import rateLimit from 'express-rate-limit';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import os from 'os';
import { execFileSync, spawnSync, spawn, execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
import http from 'http';
import zlib from 'zlib';
import { PassThrough, Writable } from 'stream';
import { WebSocketServer } from 'ws';
import * as k8s from '@kubernetes/client-node';
import yaml from 'js-yaml';
import * as azure from './azure-aks.js';
import compression from 'compression';
import { registerAssistant } from './assistant.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { randomUUID } from 'crypto';
import { AsyncLocalStorage } from 'async_hooks';
import { createMcpServer, mcpToolNames } from './mcp.js';
import * as awsEks from './aws-eks.js';
import * as gke from './gke.js';
import * as trivyScan from './trivy-scan.js';
import * as demo from './demo.js';
import { ensurePtyHelperExecutable } from './lib/pty-helper.mjs';
import { createMetricResponseCache } from './lib/metric-response-cache.mjs';
import { searchCharts, chartVersions } from './lib/artifacthub.mjs';
import { detectForeignTrivy } from './lib/trivy-detect.mjs';
import { tokenHelperPath } from './lib/resource-path.mjs';
import { newToken, presentedToken, scopeFor, hostAllowed, authorize, isGuardedPath, normalizeApiPath } from './lib/local-auth.mjs';
import { redactApiResponse } from './lib/redact.mjs';
import { sanitizeText } from './lib/scrub.mjs';
import { writePrivateFile, hardenAppFiles } from './lib/secure-fs.mjs';

// node-pty powers the pod terminal (a real PTY bridged to `kubectl exec`). Load
// it defensively so a missing/unbuildable native module never crashes the whole
// server — only the terminal feature is disabled in that (rare) case.
let pty = null;
try {
  // Restore node-pty's spawn-helper execute bit BEFORE first use, so pod
  // terminals don't fail with "posix_spawnp failed". See lib/pty-helper.mjs.
  ensurePtyHelperExecutable({ currentOnly: true });
  pty = (await import('node-pty')).default;
} catch (e) {
  console.warn('[terminal] node-pty is unavailable; pod shells are disabled:', e.message);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
// Match routes case-sensitively. Express 4 ignores case by default, so
// `/API/exec` reached the `/api/exec` handler while the token guard (which
// checks the path) let it through. Must be set before the first route/use.
app.set('case sensitive routing', true);
const requestContext = new AsyncLocalStorage();
// Backend port (3001). In dev, Vite (3000) proxies /api and /ws here; in the
// Docker image this same server also serves the built UI. Map it at runtime
// with `docker run -p <host>:3001`. K8SIGHT_PORT overrides it (tests); the
// generic PORT variable is deliberately ignored so an unrelated value in the
// user's shell can't move the backend away from where the app expects it.
const PORT = Number(process.env.K8SIGHT_PORT) || 3001;
const CLIENT_DIST = path.join(__dirname, 'client', 'dist');
// CLI-free AKS token helper — app-imported AAD clusters exec this instead of
// kubelogin, so neither `az` nor `kubelogin` is needed at runtime. Bundled and
// resolved to its unpacked location so it stays spawnable under asar.
const AZURE_TOKEN_HELPER = tokenHelperPath(import.meta.url, 'azure-token');

// Response caching with TTL
const cache = new Map();
const inFlight = new Map();
const MAX_CACHE_ENTRIES = 500;
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
const metricResponseCache = createMetricResponseCache({
  refreshAfterMs: 2_000,
  staleAfterMs: 8_000,
  retryBaseMs: 1_000,
  retryMaxMs: 4_000,
  maxEntries: 300
});
const CACHE_TTL = {
  resources: 30000, // 30 seconds
  events: 15000,    // 15 seconds
  namespaces: 60000, // 60 seconds
  yaml: 60000        // 60 seconds
};

// Include the context at the moment the caller creates its key. Both response
// cache and single-flight callers use this helper, so a request from a previous
// cluster cannot be reused by a request after a context switch.
const getActiveContext = () => requestContext.getStore() ?? currentContext ?? '';
const getCacheKey = (prefix, params = {}) => `${prefix}:${JSON.stringify({ ...params, context: getActiveContext() })}`;
const pruneExpiredCache = (now = Date.now()) => {
  let retainedBytes = 0;
  for (const [key, item] of cache) {
    if (now > item.expiry) cache.delete(key);
    else retainedBytes += item.sizeBytes || 0;
  }
  return retainedBytes;
};
const setCache = (key, value, ttl) => {
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return; // A non-serializable value should not make a successful response fail.
  }
  if (typeof serialized !== 'string') return;

  const sizeBytes = Buffer.byteLength(key, 'utf8') + Buffer.byteLength(serialized, 'utf8') + 64;
  if (sizeBytes > MAX_CACHE_BYTES) {
    cache.delete(key);
    return;
  }

  const now = Date.now();
  let cacheBytes = pruneExpiredCache(now);
  const previous = cache.get(key);
  if (previous) cacheBytes -= previous.sizeBytes || 0;
  cache.delete(key); // Refresh insertion order for LRU eviction.
  cache.set(key, { value, expiry: now + ttl, sizeBytes });
  cacheBytes += sizeBytes;
  while (cache.size > MAX_CACHE_ENTRIES || cacheBytes > MAX_CACHE_BYTES) {
    const oldestKey = cache.keys().next().value;
    const oldest = cache.get(oldestKey);
    cache.delete(oldestKey);
    cacheBytes -= oldest?.sizeBytes || 0;
  }
};
const getCache = (key) => {
  const item = cache.get(key);
  if (!item) return null;
  if (Date.now() > item.expiry) {
    cache.delete(key);
    return null;
  }
  // Map iteration order is insertion order; moving a hit to the end makes the
  // first key the least recently used entry when the cap is reached.
  cache.delete(key);
  cache.set(key, item);
  return item.value;
};
const runSingleFlight = (key, operation) => {
  const scopedKey = `${getActiveContext()}::${key}`;
  const pending = inFlight.get(scopedKey);
  if (pending) return pending;
  const promise = Promise.resolve().then(operation).finally(() => {
    if (inFlight.get(scopedKey) === promise) inFlight.delete(scopedKey);
  });
  inFlight.set(scopedKey, promise);
  return promise;
};
const getMetricResponse = (key, loader) => metricResponseCache.get(key, loader);

app.use(compression());

// ------------------------------------------------------------------
// Origin guard (replaces the old wildcard CORS). The backend exposes a
// read/write cluster API and an exec WebSocket with no per-request auth, so a
// browser page on another origin must not be able to drive it with the user's
// ambient credentials. Paired with the loopback bind below (LAN protection),
// this closes the drive-by / cross-site vector without any frontend change.
//
//   • No Origin header  → allowed. Non-browser clients (curl, MCP over stdio,
//     the server's own self-HTTP MCP calls) never send one; same-origin GET
//     navigations may omit it too.
//   • Origin host == Host header → allowed. Covers same-origin production,
//     packaged Electron (127.0.0.1:PORT) and any Docker/reverse-proxy host,
//     with no host list to maintain.
//   • Dev origins (Vite proxy forwards the browser's localhost:3000 Origin
//     while the Host becomes localhost:PORT) and any ALLOWED_ORIGINS entries
//     → allowed.
//   • Anything else with an Origin → 403.
const DEV_ORIGINS = new Set([
  'http://localhost:3000', 'http://127.0.0.1:3000',
  `http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`,
]);
const EXTRA_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
for (const o of EXTRA_ORIGINS) DEV_ORIGINS.add(o);

const isAllowedOrigin = (origin, host) => {
  if (!origin) return true; // non-browser client, or same-origin request with no Origin
  if (DEV_ORIGINS.has(origin)) return true;
  try { return new URL(origin).host === host; } catch { return false; }
};

// Guard the API and MCP surface. Static assets (the built UI) are intentionally
// not guarded — they carry no cluster capability.
app.use((req, res, next) => {
  if (!isGuardedPath(req.path)) return next();
  if (isAllowedOrigin(req.headers.origin, req.headers.host)) return next();
  return res.status(403).json({ error: 'Cross-origin request rejected' });
});

// ------------------------------------------------------------------
// Access control. Loopback is not a security boundary (any local process,
// another OS user, or a DNS-rebinding web page can reach it), so:
//   1. Host allow-list on every request (DNS rebinding).
//   2. A token on every /api and /mcp request, and on /ws/exec (see
//      lib/local-auth.mjs for the UI vs MCP scopes and what MCP may call).
//   3. MCP-scope responses have Secret values redacted unless the user opted
//      in to raw secret access.
// ------------------------------------------------------------------
const EXTRA_HOSTS = (process.env.ALLOWED_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean);
// UI token: per launch. The desktop app passes one in (and hands it to the
// renderer over IPC); otherwise it's generated here and printed in the startup
// URL for browser/Docker use.
const UI_TOKEN_FROM_ENV = !!process.env.K8SIGHT_API_TOKEN;
const UI_TOKEN = process.env.K8SIGHT_API_TOKEN || newToken();
const tokens = () => ({ uiToken: UI_TOKEN, mcpToken: getMcpToken() });

app.use((req, res, next) => {
  if (!hostAllowed(req.headers.host, EXTRA_HOSTS)) {
    return res.status(421).json({ error: 'Unrecognised Host header. Add it to ALLOWED_HOSTS if this is a deliberate proxy.' });
  }
  return next();
});

// Rate-limit the API/MCP surface *before* the auth check, so the authorization
// handler itself is throttled (e.g. a runaway client or same-origin script
// hammering the API, or token-guessing against the auth check). The server binds
// to loopback and enforces same-origin, so this is defense-in-depth rather than a
// perimeter control — hence a generous fixed-window cap.
const apiLimiter = rateLimit({
  windowMs: 60_000,
  limit: Number(process.env.RATE_LIMIT_MAX) || 1000, // requests/min/IP
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many requests' },
});
app.use('/api', apiLimiter);
app.use('/mcp', apiLimiter);

app.use((req, res, next) => {
  if (!isGuardedPath(req.path)) return next();
  const scope = scopeFor(presentedToken(req.headers, req.originalUrl), tokens());
  const verdict = authorize({ scope, method: req.method, path: req.path, mcpAllowWrite });
  if (!verdict.ok) {
    // Distinguish "bad/missing k8sight token" from other 401s (e.g. "not
    // signed in to Azure") so the UI only shows its access-link screen for this.
    if (verdict.status === 401) res.set('X-K8sight-Auth', 'token-required');
    return res.status(verdict.status).json({ error: verdict.error });
  }
  req.authScope = scope;
  if (scope === 'mcp' && !mcpAllowSecrets && req.method === 'GET') {
    const json = res.json.bind(res);
    res.json = (body) => json(redactApiResponse(normalizeApiPath(req.path), body));
  }
  return next();
});

app.use(express.json());

// Route parameters are passed to kubectl and helm as arguments. Refuse values
// that kubectl would read as a flag (a leading "-", e.g. `--kubeconfig=…`),
// that select several types or objects (","), or that carry whitespace or
// control characters. A lone "-" is the UI's "no namespace" marker.
const K8S_NAMESPACE = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const SAFE_ROUTE_PARAM = /^[A-Za-z0-9_.:@][A-Za-z0-9_.:@-]{0,252}$/;
for (const param of ['namespace', 'name', 'kind', 'kindKey', 'pod', 'group', 'version', 'plural', 'resourceType', 'id']) {
  app.param(param, (req, res, next, value) => (
    value === '-' || SAFE_ROUTE_PARAM.test(String(value))
      ? next()
      : res.status(400).json({ error: `Invalid ${param}` })));
}

// Keep the selected Kubernetes context stable for the full lifetime of each
// request, including helpers that form cache keys after an await.
app.use((req, res, next) => requestContext.run(currentContext || '', next));

// ------------------------------------------------------------------
// Demo mode — when the active context is the synthetic 'demo-cluster',
// serve an in-memory cluster (demo.js) so every feature is explorable with
// no real cluster. This single interception covers all data + mutation
// endpoints; config/cloud/MCP/static fall through, and the assistant is
// handled explicitly (canned, no LLM needed).
// ------------------------------------------------------------------
app.use((req, res, next) => {
  if (!demo.isDemo(currentContext)) return next();
  const p = req.path;
  // Real config handlers stay in charge (they are demo-aware).
  if (p === '/api/config/status' || p === '/api/config/context' ||
      p === '/api/config/load' || p === '/api/config/reload') return next();
  // Auth always "passes" in demo.
  if (p === '/api/config/auth') return res.json({ ok: true, currentContext: demo.DEMO_CONTEXT });
  // Assistant: report enabled + stream canned answers (no LLM required).
  if (p === '/api/assistant/status') {
    return res.json({ enabled: true, source: 'demo', editable: false, baseUrl: '', model: 'k8sight-demo (canned)' });
  }
  if (p === '/api/assistant/chat' && req.method === 'POST') return demoAssistantChat(req, res);
  // Cloud sign-in, agent detection, MCP, version and non-API paths are unchanged.
  if (p.startsWith('/api/azure') || p.startsWith('/api/aws') ||
      p.startsWith('/api/ai-agents') || p === '/mcp' || p === '/api/version' ||
      !p.startsWith('/api/')) return next();
  // Everything else under /api is cluster data → the synthetic cluster.
  if (demo.handle(req, res)) return;
  return next();
});

// Canned, streamed assistant reply for demo mode — matches the SSE event
// shape of /api/assistant/chat (token / tool / done).
function demoAssistantChat(req, res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  const send = (type, data) => { res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`); res.flush?.(); };
  const history = (req.body && req.body.messages) || [];
  const last = [...history].reverse().find((m) => m && m.role === 'user');
  const { text, toolCalls } = demo.aiReply(last?.text || '');
  (toolCalls || []).forEach((name) => send('tool', { name, input: {} }));
  const words = String(text).split(/(\s+)/);
  let i = 0;
  const tick = () => {
    if (res.writableEnded) return;
    if (i >= words.length) { send('done', {}); return res.end(); }
    send('token', { text: words[i++] });
    setTimeout(tick, 18);
  };
  // Stop streaming if the client actually disconnects (res 'close', not req —
  // req 'close' fires as soon as the small POST body is read).
  res.on('close', () => { i = words.length; });
  setTimeout(tick, (toolCalls && toolCalls.length) ? 250 : 0);
}

// Serve the built frontend in production (when client/dist exists)
if (fs.existsSync(CLIENT_DIST)) {
  app.use(express.static(CLIENT_DIST));
}

let currentContext = null;
let kubeConfig = null;

// The app switches context in-memory (kubeConfig.setCurrentContext); the on-disk
// kubeconfig that `kubectl` reads does NOT reflect that. So every kubectl
// shell-out must be told which context to use, or it silently targets a
// different cluster after the user switches. kctl() builds the argv form — the
// only form used now, so the context name is never interpolated into a shell
// string (which would allow injection from a hostile kubeconfig's context name).
const kctl = (...args) => {
  const context = getActiveContext();
  return context ? ['--context', context, ...args] : args;
};

const getKubeConfigPath = () => {
  const envPath = process.env.KUBECONFIG;
  if (envPath) return envPath;
  // HOME may be unset for a non-root container user; fall back to os.homedir().
  const home = process.env.HOME || os.homedir();
  return path.join(home, '.kube', 'config');
};

const loadKubeConfig = (configPath) => {
  try {
    kubeConfig = new k8s.KubeConfig();
    kubeConfig.loadFromFile(configPath);
    currentContext = kubeConfig.getCurrentContext();
    return true;
  } catch (error) {
    console.error('Failed to load kubeconfig:', error.message);
    return false;
  }
};

// Initialize with default kubeconfig
const defaultPath = getKubeConfigPath();
if (fs.existsSync(defaultPath)) {
  loadKubeConfig(defaultPath);
}

// API Endpoints

// App version — single source of truth is the repo VERSION file; falls back to
// package.json (VERSION isn't shipped in the Docker image, but package.json is
// and is kept in sync by scripts/sync-version.mjs).
let APP_VERSION = null;
const getAppVersion = () => {
  if (APP_VERSION) return APP_VERSION;
  try {
    APP_VERSION = fs.readFileSync(path.join(__dirname, 'VERSION'), 'utf8').trim();
  } catch {
    try {
      APP_VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version;
    } catch {
      APP_VERSION = 'unknown';
    }
  }
  return APP_VERSION;
};

app.get('/api/version', (req, res) => {
  res.json({ version: getAppVersion() });
});

// Persisted app settings (small JSON in the user config dir). Used so the
// desktop app can toggle MCP write tools from the UI instead of an env var.
const SETTINGS_DIR = path.join(os.homedir(), '.config', 'k8s-manager');
const SETTINGS_FILE = path.join(SETTINGS_DIR, 'settings.json');
function readSettings() {
  try { return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch { return {}; }
}
function writeSettings(patch) {
  const next = { ...readSettings(), ...patch };
  try {
    writePrivateFile(SETTINGS_FILE, JSON.stringify(next, null, 2));
  } catch (e) { /* best-effort */ }
  return next;
}
// MCP write tools: the persisted UI toggle wins; MCP_ALLOW_WRITE is the initial
// default when nothing has been set yet.
let mcpAllowWrite = (() => {
  const s = readSettings();
  if (typeof s.mcpAllowWrite === 'boolean') return s.mcpAllowWrite;
  return ['1', 'true', 'yes'].includes(String(process.env.MCP_ALLOW_WRITE || '').toLowerCase());
})();

// Raw Kubernetes Secret values are redacted for MCP clients unless the user
// explicitly opts in (Preferences → MCP Server).
let mcpAllowSecrets = readSettings().mcpAllowSecrets === true;
// MCP token: persisted (0600) so agent configs survive restarts; rotatable.
function getMcpToken() {
  const s = readSettings();
  if (typeof s.mcpToken === 'string' && s.mcpToken.length >= 32) return s.mcpToken;
  return writeSettings({ mcpToken: newToken() }).mcpToken;
}

// MCP connection info for the Preferences → MCP section. The HTTP endpoint is
// this same server at /mcp; write tools are gated by `mcpAllowWrite`.
app.get('/api/mcp/info', (req, res) => {
  const { readTools, writeTools } = mcpToolNames();
  res.json({ allowWrite: mcpAllowWrite, allowSecrets: mcpAllowSecrets, token: getMcpToken(), port: PORT, readTools, writeTools });
});

// Generate a new MCP token; agents configured with the old one stop working.
app.post('/api/mcp/token/rotate', (req, res) => {
  writeSettings({ mcpToken: newToken() });
  res.json({ token: getMcpToken() });
});

// Toggle MCP write tools from the UI (persisted). Takes effect for new MCP
// sessions — a connected agent must reconnect to pick up the new tool set.
app.post('/api/mcp/config', (req, res) => {
  const remoteAddr = req.socket.remoteAddress || '';
  const isLocalRequest = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remoteAddr);
  if (!isLocalRequest) {
    return res.status(403).json({ error: 'This endpoint is only accessible from localhost' });
  }
  const { allowWrite, allowSecrets } = req.body || {};
  if (typeof allowWrite !== 'boolean' && typeof allowSecrets !== 'boolean') {
    return res.status(400).json({ error: 'allowWrite or allowSecrets (boolean) is required' });
  }
  if (typeof allowWrite === 'boolean') { mcpAllowWrite = allowWrite; writeSettings({ mcpAllowWrite: allowWrite }); }
  if (typeof allowSecrets === 'boolean') { mcpAllowSecrets = allowSecrets; writeSettings({ mcpAllowSecrets: allowSecrets }); }
  res.json({ allowWrite: mcpAllowWrite, allowSecrets: mcpAllowSecrets });
});

// ---- Google GKE (CLI-free) ------------------------------------------------
app.get('/api/gke/status', (req, res) => res.json(gke.getStatus()));

// Service-account key sign-in: validate the key, persist it, return clusters.
app.post('/api/gke/service-account', async (req, res) => {
  try {
    const clusters = await gke.loginWithServiceAccount(req.body?.key);
    res.json({ clusters });
  } catch (e) { res.status(400).json({ error: firstLine(e.message) }); }
});

// Browser (OAuth) sign-in.
app.post('/api/gke/browser/login', async (req, res) => {
  try { res.json(await gke.startBrowserLogin()); }
  catch (e) { res.status(400).json({ error: firstLine(e.message) }); }
});
app.get('/api/gke/browser/status', (req, res) => res.json(gke.loginStatus()));
app.post('/api/gke/browser/cancel', (req, res) => { gke.cancelLogin(); res.json({ ok: true }); });
app.post('/api/gke/signout', (req, res) => { gke.signOut(); res.json({ ok: true }); });

// List clusters using the current (browser or key) sign-in.
app.get('/api/gke/clusters', async (req, res) => {
  try {
    if (!gke.readCreds()) return res.status(401).json({ error: 'Not signed in to Google' });
    res.json({ clusters: await gke.discoverClusters() });
  } catch (e) { res.status(400).json({ error: firstLine(e.message) }); }
});

// Import selected clusters into the kubeconfig.
app.post('/api/gke/import', async (req, res) => {
  const { clusters = [] } = req.body || {};
  if (!Array.isArray(clusters) || clusters.length === 0) return res.status(400).json({ error: 'No clusters selected' });
  const imported = [], failed = [], replaced = [];
  for (const c of clusters) {
    try {
      const { context, replacedExternalAuth } = gke.writeCluster(c);
      imported.push(c.name);
      if (replacedExternalAuth) replaced.push(context);
    }
    catch (e) { failed.push({ name: c?.name || '?', error: firstLine(e.message) }); }
  }
  const prev = currentContext;
  const p = getKubeConfigPath();
  if (fs.existsSync(p)) loadKubeConfig(p);
  if (prev && kubeConfig?.contexts.some((c) => c.name === prev)) { kubeConfig.setCurrentContext(prev); currentContext = prev; }
  cache.clear();
  res.json({ imported, failed, replaced, contexts: kubeConfig?.contexts.map((c) => c.name) || [], currentContext });
});

app.get('/api/config/status', (req, res) => {
  const demoInfo = demo.demoContextInfo(); // { name, cluster, provider: 'demo' }

  // Tag each context with its cloud provider (derived from the cluster's server
  // URL) so the UI can group and icon them.
  const providerOf = (server = '', name = '') => {
    const s = server.toLowerCase();
    // Match on the parsed hostname (not a substring of the whole URL) so a URL
    // like https://evil.com/.eks.amazonaws.com can't be misclassified.
    let host = '';
    try { host = new URL(server).hostname.toLowerCase(); } catch { /* not a URL */ }
    const hostEndsWith = (suffix) => host === suffix.replace(/^\./, '') || host.endsWith(suffix);
    if (hostEndsWith('.azmk8s.io')) return 'azure';
    if (hostEndsWith('.eks.amazonaws.com')) return 'aws';
    // GKE is reached on a bare public IP, so the server URL rarely helps. Both
    // gcloud and this app name their contexts gke_<project>_<location>_<cluster>,
    // which is the most reliable signal.
    if (hostEndsWith('.googleapis.com') || hostEndsWith('.gke.goog') || name.toLowerCase().startsWith('gke_')) return 'gcp';
    if (/(127\.0\.0\.1|localhost|:6443|:8443|host\.docker|kubernetes\.docker|minikube|kind|orbstack|rancher)/.test(s)) return 'local';
    return 'other';
  };

  let contexts = [], contextsInfo = [], clusters = [];
  if (kubeConfig) {
    const clusterByName = new Map(kubeConfig.clusters.map((c) => [c.name, c]));
    contextsInfo = kubeConfig.contexts.map((c) => {
      const cl = clusterByName.get(c.cluster);
      return { name: c.name, cluster: c.cluster, provider: providerOf(cl?.server, c.name) };
    });
    contexts = kubeConfig.contexts.map((c) => c.name);
    clusters = kubeConfig.clusters.map((c) => c.name);
  }

  // The synthetic demo cluster is always offered, listed first.
  contexts = [demoInfo.name, ...contexts];
  contextsInfo = [demoInfo, ...contextsInfo];
  clusters = [demoInfo.cluster, ...clusters];

  const inDemo = demo.isDemo(currentContext);
  if (!kubeConfig && !inDemo) {
    const attemptedPath = getKubeConfigPath();
    return res.json({
      loaded: false,
      contexts,
      contextsInfo,
      defaultPath: attemptedPath,
      exists: fs.existsSync(attemptedPath),
    });
  }

  res.json({
    loaded: true,
    currentContext: inDemo ? demoInfo.name : currentContext,
    path: inDemo ? 'demo (synthetic cluster)' : getKubeConfigPath(),
    contexts,
    contextsInfo,
    clusters,
  });
});

app.post('/api/config/load', (req, res) => {
  const { filePath } = req.body;

  if (!fs.existsSync(filePath)) {
    return res.status(400).json({ error: 'File not found' });
  }

  if (loadKubeConfig(filePath)) {
    // kubectl and helm are run with only --context, so they would still read the
    // default kubeconfig; a same-named context there would point at another
    // cluster. Point child processes (and reloads) at the file the user loaded.
    process.env.KUBECONFIG = path.resolve(filePath);
    cache.clear();
    res.json({
      success: true,
      currentContext,
      contexts: kubeConfig.contexts.map(c => c.name)
    });
  } else {
    res.status(400).json({ error: 'Invalid kubeconfig format' });
  }
});

app.post('/api/config/context', (req, res) => {
  const { contextName } = req.body;

  // Enter the synthetic demo cluster (works with no kubeconfig at all).
  if (demo.isDemo(contextName)) {
    currentContext = demo.DEMO_CONTEXT;
    cache.clear();
    return res.json({ success: true, currentContext });
  }

  if (!kubeConfig) {
    return res.status(400).json({ error: 'No kubeconfig loaded' });
  }

  const context = kubeConfig.contexts.find(c => c.name === contextName);
  if (!context) {
    return res.status(400).json({ error: 'Context not found' });
  }

  try {
    // Switch the active context in-memory. This avoids shelling out to kubectl
    // (which may be absent in a packaged app and permanently rewrites the user's
    // kubeconfig on disk). Every handler builds its API client fresh via
    // kubeConfig.makeApiClient(), so subsequent requests use the new context.
    kubeConfig.setCurrentContext(contextName);
    currentContext = kubeConfig.getCurrentContext();

    // Drop everything cached against the previous cluster so the UI doesn't show
    // stale data (namespaces, resources, storage, rbac, …) after the switch.
    cache.clear();

    res.json({ success: true, currentContext });
  } catch (error) {
    res.status(500).json({ error: `Failed to set context: ${error.message}` });
  }
});

// Reload the kubeconfig from disk, preserving the in-memory selected context.
// Building a fresh KubeConfig drops any cached exec-credential token, so after
// an external re-login (`az login`, `aws sso login`, or the in-app sign-in flow)
// the next auth check picks up the new token instead of reusing the stale one.
app.post('/api/config/reload', (req, res) => {
  const p = getKubeConfigPath();
  if (!fs.existsSync(p)) return res.status(400).json({ error: 'No kubeconfig found' });
  const prev = currentContext;
  if (!loadKubeConfig(p)) return res.status(500).json({ error: 'Failed to reload kubeconfig' });
  if (prev && kubeConfig?.contexts.some((c) => c.name === prev)) {
    kubeConfig.setCurrentContext(prev);
    currentContext = prev;
  }
  cache.clear();
  res.json({ success: true, currentContext });
});

// ------------------------------------------------------------------
// Azure AKS integration — two sign-in methods.
//
//  1) 'browser' (default, CLI-free): OAuth auth-code + PKCE in the system
//     browser (see azure-aks.js) + the ARM REST API. The browser carries the
//     device's compliance state, so it satisfies managed-device Conditional
//     Access policies (device-code cannot).
//  2) 'az': the classic Azure CLI flow (`az login` / `az aks …`), used when the
//     user prefers it or the browser flow is blocked. Only offered if `az` is
//     on PATH.
// ------------------------------------------------------------------
const firstLine = (s) => (s || '').split('\n').map((x) => x.trim()).filter(Boolean)[0] || '';

// az CLI helpers (method 'az').
const runAz = (args, timeout = 60000) => new Promise((resolve, reject) => {
  execFile('az', args, { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, timeout }, (err, stdout, stderr) => {
    if (err) return reject(new Error((stderr || err.message || '').trim()));
    resolve(stdout);
  });
});
const azJson = async (args, timeout) => JSON.parse(await runAz([...args, '-o', 'json'], timeout));

let azureMethod = 'browser';  // active sign-in method
let azLogin = null;           // az login session: { proc, status, method, userCode, verificationUrl, error, buffer }

app.get('/api/azure/status', async (req, res) => {
  const azInstalled = await commandExists('az');
  const loggedIn = azure.isLoggedIn() || (azureMethod === 'az' && azLogin?.status === 'done');
  const account = azure.isLoggedIn() ? azure.loginStatus().account : undefined;
  res.json({ installed: true, azInstalled, loggedIn, method: azureMethod, account: account ? { name: account } : undefined });
});

app.post('/api/azure/login', async (req, res) => {
  const method = req.body?.method === 'az' ? 'az' : 'browser';
  const tenant = (req.body?.tenant || 'organizations').toString();
  azureMethod = method;

  if (method === 'browser') {
    try {
      const { authUrl } = await azure.startBrowserLogin(tenant);
      res.json({ method: 'browser', status: 'pending', authUrl });
    } catch (e) { res.status(500).json({ error: firstLine(e.message) }); }
    return;
  }

  // az method — spawn `az login` (browser by default; device-code on request).
  if (!(await commandExists('az'))) return res.status(400).json({ error: 'Azure CLI (az) is not installed or not on PATH.' });
  const useDeviceCode = req.body?.deviceCode === true;
  let proc;
  try { proc = spawn('az', ['login', '--only-show-errors', ...(useDeviceCode ? ['--use-device-code'] : [])], { env: process.env }); }
  catch (e) { return res.status(500).json({ error: `Failed to launch az login: ${e.message}` }); }
  const session = { proc, status: 'pending', method: useDeviceCode ? 'device' : 'browser', userCode: null, verificationUrl: 'https://microsoft.com/devicelogin', error: null, buffer: '' };
  azLogin = session;
  let replied = false;
  const reply = () => { if (replied || res.headersSent) return; replied = true; res.json({ method: 'az', submethod: session.method, status: session.status, userCode: session.userCode, verificationUrl: session.verificationUrl, error: session.error }); };
  const onData = (buf) => {
    session.buffer += buf.toString();
    const code = session.buffer.match(/enter the code\s+([A-Z0-9]{6,})/i);
    const url = session.buffer.match(/(https?:\/\/\S*devicelogin\S*)/i);
    if (code) { session.userCode = code[1]; session.method = 'device'; }
    if (url) session.verificationUrl = url[1].replace(/[.,)]+$/, '');
    if (session.userCode) reply();
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  proc.on('exit', (codeNum) => { session.status = codeNum === 0 ? 'done' : 'error'; if (codeNum !== 0 && !session.error) session.error = firstLine(session.buffer) || `az login exited (${codeNum})`; reply(); });
  proc.on('error', (e) => { session.status = 'error'; session.error = e.message; reply(); });
  setTimeout(reply, 1500);
});

app.get('/api/azure/login/status', (req, res) => {
  if (azureMethod === 'az') {
    if (!azLogin) return res.json({ status: 'idle' });
    return res.json({ status: azLogin.status, method: 'az', submethod: azLogin.method, userCode: azLogin.userCode, verificationUrl: azLogin.verificationUrl, error: azLogin.error });
  }
  res.json(azure.loginStatus());
});

app.post('/api/azure/login/cancel', (req, res) => {
  try { azLogin?.proc?.kill(); } catch { /* ignore */ }
  azLogin = null;
  azure.cancelLogin();
  res.json({ ok: true });
});

app.get('/api/azure/clusters', async (req, res) => {
  try {
    let clusters, subscriptions;
    if (azureMethod === 'az') {
      const subs = await azJson(['account', 'list', '--all'], 30000);
      const enabled = subs.filter((s) => s.state === 'Enabled');
      const perSub = await Promise.all(enabled.map(async (s) => {
        try {
          const list = await azJson(['aks', 'list', '--subscription', s.id, '--only-show-errors'], 90000);
          return list.map((a) => ({
            name: a.name,
            resourceGroup: a.resourceGroup || a.nodeResourceGroup?.replace(/^MC_/, '').split('_')[0],
            subscriptionId: s.id, subscriptionName: s.name, location: a.location,
            kubernetesVersion: a.currentKubernetesVersion || a.kubernetesVersion,
            powerState: a.powerState?.code || a.provisioningState,
          }));
        } catch { return []; }
      }));
      clusters = perSub.flat().sort((a, b) => a.name.localeCompare(b.name));
      subscriptions = enabled.length;
    } else {
      if (!azure.isLoggedIn()) return res.status(401).json({ error: 'Not signed in to Azure' });
      ({ clusters, subscriptions } = await azure.listAllClusters());
    }
    const existing = new Set((kubeConfig?.contexts || []).map((c) => c.name));
    const existingClusters = new Set((kubeConfig?.clusters || []).map((c) => c.name));
    for (const c of clusters) c.imported = existing.has(c.name) || existingClusters.has(c.name);
    res.json({ clusters, subscriptions });
  } catch (e) {
    res.status(500).json({ error: firstLine(e.message) });
  }
});

// Merge a fetched kubeconfig (YAML string) into an on-disk kubeconfig object,
// de-duplicating clusters/users/contexts by name.
// Rewrite an AAD cluster's kubeconfig user so it authenticates via our bundled
// azure-token.js (CLI-free) instead of the kubelogin exec that ARM/az returns.
// Cert-based users (non-AAD / --admin) have no exec and pass through untouched.
// The well-known AKS AAD server app id is used when the source omits --server-id.
const AKS_AAD_SERVER_ID = '6dae42f8-4368-4678-94ff-3960e28e3630';
function nativizeAksExec(kcYaml) {
  const kc = yaml.load(kcYaml) || {};
  for (const u of (kc.users || [])) {
    const exec = u?.user?.exec;
    if (!exec) continue; // cert-based user — already CLI-free
    const args = Array.isArray(exec.args) ? exec.args : [];
    const getArg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
    const serverId = getArg('--server-id') || AKS_AAD_SERVER_ID;
    const tenant = getArg('--tenant-id') || getArg('--tenant') || azure.getTenant() || 'organizations';
    u.user.exec = {
      apiVersion: 'client.authentication.k8s.io/v1beta1',
      command: process.execPath, // node
      args: [AZURE_TOKEN_HELPER, '--server-id', serverId, '--tenant', tenant],
      interactiveMode: 'Never',
      provideClusterInfo: false,
    };
  }
  return yaml.dump(kc);
}

function mergeKubeconfigYaml(existingPath, incomingYaml) {
  let base = { apiVersion: 'v1', kind: 'Config', clusters: [], users: [], contexts: [], 'current-context': '' };
  try { if (fs.existsSync(existingPath)) base = { ...base, ...(yaml.load(fs.readFileSync(existingPath, 'utf-8')) || {}) }; } catch { /* start fresh */ }
  for (const k of ['clusters', 'users', 'contexts']) if (!Array.isArray(base[k])) base[k] = [];
  const incoming = yaml.load(incomingYaml) || {};
  const mergeBy = (list, add) => {
    for (const item of (add || [])) {
      const i = list.findIndex((x) => x.name === item.name);
      if (i >= 0) list[i] = item; else list.push(item);
    }
  };
  mergeBy(base.clusters, incoming.clusters);
  mergeBy(base.users, incoming.users);
  mergeBy(base.contexts, incoming.contexts);
  return base;
}

app.post('/api/azure/import', async (req, res) => {
  const { clusters = [], admin = false } = req.body || {};
  if (!Array.isArray(clusters) || clusters.length === 0) return res.status(400).json({ error: 'No clusters selected' });
  if (azureMethod === 'browser' && !azure.isLoggedIn()) return res.status(401).json({ error: 'Not signed in to Azure' });

  const p = getKubeConfigPath();
  const imported = [], failed = [];
  for (const c of clusters) {
    if (!c?.name || !c?.resourceGroup || !c?.subscriptionId) { failed.push({ name: c?.name || '?', error: 'Missing cluster identifiers' }); continue; }
    try {
      if (azureMethod === 'az') {
        // `az aks get-credentials` writes/merges into the kubeconfig itself.
        const args = ['aks', 'get-credentials', '-g', c.resourceGroup, '-n', c.name, '--subscription', c.subscriptionId, '--overwrite-existing', '--only-show-errors'];
        if (admin) args.push('--admin');
        await runAz(args, 90000);
      } else {
        // Browser/REST: fetch the kubeconfig and merge it in ourselves. For AAD
        // clusters (non-admin), rewrite the kubelogin exec to our bundled
        // azure-token.js so the cluster needs neither `az` nor `kubelogin`.
        const raw = await azure.getClusterKubeconfig(c.subscriptionId, c.resourceGroup, c.name, admin);
        const kc = admin ? raw : nativizeAksExec(raw);
        const merged = mergeKubeconfigYaml(p, kc);
        writePrivateFile(p, yaml.dump(merged)); // persist incrementally; owner-only
      }
      imported.push(c.name);
    } catch (e) {
      failed.push({ name: c.name, error: firstLine(e.message) });
    }
  }

  // Reload the kubeconfig so the new contexts appear immediately; keep the user
  // on the context they were already using instead of switching them away.
  const prev = currentContext;
  if (fs.existsSync(p)) loadKubeConfig(p);
  if (prev && kubeConfig?.contexts.some((c) => c.name === prev)) { kubeConfig.setCurrentContext(prev); currentContext = prev; }
  cache.clear();
  res.json({ imported, failed, contexts: kubeConfig?.contexts.map((c) => c.name) || [], currentContext });
});

// ------------------------------------------------------------------
// AWS EKS one-click integration — CLI-FREE (AWS SDK for JavaScript v3).
//
// No `aws` binary: sign in (SSO device flow / access keys / assume-role),
// discover every EKS cluster across accounts and regions, and write kubeconfig
// entries whose auth execs our native eks-token.js helper. See aws-eks.js.
// ------------------------------------------------------------------
let awsSession = null; // { sso: { accessToken, ssoRegion, startUrl }, ssoClusters: Map, poll }

app.get('/api/aws/status', async (req, res) => {
  // The SDK is bundled, so the integration is always available — no CLI needed.
  try {
    const profiles = (await awsEks.listProfiles()).map((p) => p.name);
    res.json({ installed: true, profiles });
  } catch (e) { res.json({ installed: true, profiles: [] }); }
});

app.post('/api/aws/sso-login', async (req, res) => {
  try {
    const { profile, startUrl: bodyUrl, ssoRegion: bodyRegion } = req.body || {};
    // Accept pasted URLs with a "#/..." fragment or trailing slashes. Trim the
    // fragment and trailing slashes without a backtracking regex (ReDoS-safe).
    const clean = (u) => {
      let s = String(u || '').trim();
      const hash = s.indexOf('#');
      if (hash !== -1) s = s.slice(0, hash);
      let i = s.length;
      while (i > 0 && s[i - 1] === '/') i--;
      return s.slice(0, i);
    };
    let startUrl = clean(bodyUrl), ssoRegion = bodyRegion;
    if (!startUrl || !ssoRegion) {
      // Fall back to an existing SSO profile's start URL / region.
      const all = await awsEks.listProfiles();
      const p = all.find((x) => x.name === profile) || all.find((x) => x.type === 'sso');
      startUrl = startUrl || clean(p?.ssoStartUrl);
      ssoRegion = ssoRegion || p?.ssoRegion;
    }
    // Leave ssoRegion undefined so the SDK layer auto-detects the Identity Center
    // region from the start URL (cluster discovery still scans every region).
    if (!startUrl) return res.status(400).json({ error: 'Enter your AWS SSO start URL.' });
    const session = await awsEks.ssoStartDeviceFlow({ startUrl, ssoRegion: ssoRegion || undefined });
    awsSession = { sso: null, ssoClusters: new Map(), device: session, status: 'pending', error: null };
    res.json({ status: 'pending', userCode: session.userCode, verificationUrl: session.verificationUri });
  } catch (e) { res.status(500).json({ error: firstLine(e.message) }); }
});

app.get('/api/aws/sso-login/status', async (req, res) => {
  if (!awsSession?.device) return res.json({ status: awsSession?.status || 'idle' });
  if (awsSession.status !== 'pending') return res.json({ status: awsSession.status, error: awsSession.error, userCode: awsSession.device.userCode, verificationUrl: awsSession.device.verificationUri });
  try {
    const out = await awsEks.ssoPollToken(awsSession.device);
    if (out.pending) return res.json({ status: 'pending', userCode: awsSession.device.userCode, verificationUrl: awsSession.device.verificationUri });
    awsSession.sso = { accessToken: out.accessToken, ssoRegion: awsSession.device.ssoRegion, startUrl: awsSession.device.startUrl };
    awsSession.status = 'done';
    res.json({ status: 'done' });
  } catch (e) { awsSession.status = 'error'; awsSession.error = firstLine(e.message); res.json({ status: 'error', error: awsSession.error }); }
});

app.post('/api/aws/sso-login/cancel', (req, res) => { awsSession = null; res.json({ ok: true }); });

// After SSO auth: choose an AWS account, then a role for it.
app.get('/api/aws/sso-accounts', async (req, res) => {
  if (!awsSession?.sso?.accessToken) return res.status(400).json({ error: 'Not signed in to AWS SSO' });
  try { res.json({ accounts: await awsEks.ssoListAccounts(awsSession.sso) }); }
  catch (e) { res.status(500).json({ error: firstLine(e.message) }); }
});

app.get('/api/aws/sso-roles', async (req, res) => {
  if (!awsSession?.sso?.accessToken) return res.status(400).json({ error: 'Not signed in to AWS SSO' });
  const account = req.query.account;
  if (!account) return res.status(400).json({ error: 'account is required' });
  try { res.json({ roles: await awsEks.ssoListRoles(awsSession.sso, account) }); }
  catch (e) { res.status(500).json({ error: firstLine(e.message) }); }
});

// Validate access-key / assume-role credentials and persist them as an ~/.aws
// profile so eks-token.js can read them at runtime.
app.post('/api/aws/configure', async (req, res) => {
  const { method, name, accessKeyId, secretAccessKey, sessionToken, region, roleArn, sourceProfile, sessionName } = req.body || {};
  const profile = (name || '').trim();
  if (!profile) return res.status(400).json({ error: 'A profile name is required' });
  try {
    const { credentials } = await awsEks.resolveCredentials(method, { accessKeyId, secretAccessKey, sessionToken, region, roleArn, sourceProfile, sessionName });
    await awsEks.validateCredentials(credentials, region); // fail fast on bad creds
    awsEks.saveProfile(profile, { accessKeyId, secretAccessKey, sessionToken, roleArn, sourceProfile, sessionName, region });
    res.json({ profile });
  } catch (e) { res.status(500).json({ error: firstLine(e.message) }); }
});

app.post('/api/aws/clusters', async (req, res) => {
  const { profile, account, role } = req.body || {};
  try {
    const existing = new Set((kubeConfig?.contexts || []).map((c) => c.name));
    // Active SSO session with a chosen account + role → list that account's clusters.
    if (awsSession?.sso?.accessToken && account && role) {
      const credentials = await awsEks.ssoRoleCredentials(awsSession.sso, account, role);
      awsSession.ssoSelected = { account, role, credentials };
      const { clusters, regions } = await awsEks.discoverClusters({ credentials, account });
      awsSession.ssoClusters = new Map(clusters.map((c) => [`${c.region}/${c.name}`, { ...c, account, role }]));
      return res.json({ clusters: clusters.map((c) => ({ name: c.name, region: c.region, account, imported: existing.has(c.name) })), regions });
    }
    // Otherwise use a profile's credentials (access-key / role / existing).
    const { fromNodeProviderChain } = await import('@aws-sdk/credential-providers');
    const credentials = await fromNodeProviderChain(profile ? { profile } : {})();
    const { clusters, regions } = await awsEks.discoverClusters({ credentials });
    res.json({ clusters: clusters.map((c) => ({ name: c.name, region: c.region, imported: existing.has(c.name) })), regions });
  } catch (e) { res.status(500).json({ error: firstLine(e.message) }); }
});

app.post('/api/aws/import', async (req, res) => {
  const { clusters = [], profile } = req.body || {};
  if (!Array.isArray(clusters) || clusters.length === 0) return res.status(400).json({ error: 'No clusters selected' });
  const imported = [], failed = [];
  const { fromNodeProviderChain } = await import('@aws-sdk/credential-providers');
  const { SSOClient, GetRoleCredentialsCommand } = await import('@aws-sdk/client-sso');

  for (const c of clusters) {
    if (!c?.name || !c?.region) { failed.push({ name: c?.name || '?', error: 'Missing cluster name or region' }); continue; }
    try {
      let credentials, credProfile = profile || undefined;
      const ssoInfo = awsSession?.ssoClusters?.get(`${c.region}/${c.name}`);
      if (awsSession?.sso?.accessToken && ssoInfo) {
        // Per-account SSO role credentials (short-lived). Save them as a profile
        // so the token helper can use them at runtime.
        const sso = new SSOClient({ region: awsSession.sso.ssoRegion });
        const rc = await sso.send(new GetRoleCredentialsCommand({ accessToken: awsSession.sso.accessToken, accountId: ssoInfo.account, roleName: ssoInfo.role }));
        credentials = { accessKeyId: rc.roleCredentials.accessKeyId, secretAccessKey: rc.roleCredentials.secretAccessKey, sessionToken: rc.roleCredentials.sessionToken };
        credProfile = `sso-${ssoInfo.account}`;
        awsEks.saveProfile(credProfile, { accessKeyId: credentials.accessKeyId, secretAccessKey: credentials.secretAccessKey, sessionToken: credentials.sessionToken, region: c.region });
      } else {
        credentials = await fromNodeProviderChain(profile ? { profile } : {})();
      }
      await awsEks.writeCluster({ credentials, region: c.region, name: c.name, alias: c.name, profile: credProfile });
      imported.push(c.name);
    } catch (e) { failed.push({ name: c.name, error: firstLine(e.message) }); }
  }
  // Keep the user on the cluster they were already using.
  const prev = currentContext;
  const p = getKubeConfigPath();
  if (fs.existsSync(p)) loadKubeConfig(p);
  if (prev && kubeConfig?.contexts.some((c) => c.name === prev)) { kubeConfig.setCurrentContext(prev); currentContext = prev; }
  cache.clear();
  res.json({ imported, failed, contexts: kubeConfig?.contexts.map((c) => c.name) || [], currentContext });
});

// ------------------------------------------------------------------
// Bring-your-own AI agent — detect installed CLI agents and run them in a
// terminal with the cluster context loaded. No API key.
// ------------------------------------------------------------------
const AI_AGENTS = [
  { id: 'claude', name: 'Claude Code', command: 'claude', desc: 'The coding assistant by Anthropic', install: 'https://docs.anthropic.com/en/docs/claude-code' },
  { id: 'copilot', name: 'GitHub Copilot CLI', command: 'copilot', desc: 'AI pair programmer by GitHub', install: 'https://github.com/github/gh-copilot' },
  { id: 'gemini', name: 'Gemini CLI', command: 'gemini', desc: 'Google Gemini in your terminal', install: 'https://github.com/google-gemini/gemini-cli' },
  { id: 'codex', name: 'Codex CLI', command: 'codex', desc: 'OpenAI Codex coding agent', install: 'https://github.com/openai/codex' },
  { id: 'opencode', name: 'OpenCode', command: 'opencode', desc: 'Open-source terminal AI agent', install: 'https://opencode.ai' },
];
// Detect a CLI regardless of how the app was launched. A GUI-launched app
// inherits a minimal PATH, and a login shell (`-lc`) sources ~/.zprofile but
// NOT ~/.zshrc — where installers like Claude Code's add ~/.local/bin. Relying
// on any single shell invocation therefore misses tools. Instead we search the
// process PATH, the login-shell PATH, and a set of well-known bin directories.
let loginPathCache;
const loginShellPath = () => new Promise((resolve) => {
  if (loginPathCache !== undefined) return resolve(loginPathCache);
  execFile(process.env.SHELL || '/bin/sh', ['-lc', 'printf %s "$PATH"'], { timeout: 8000 }, (err, stdout) => {
    resolve((loginPathCache = (!err && stdout ? String(stdout).trim() : '')));
  });
});
// Well-known bin directories a GUI-launched app's minimal PATH usually omits.
const knownBinDirs = () => {
  const home = process.env.HOME || os.homedir();
  return [
    `${home}/.local/bin`, `${home}/bin`, `${home}/.npm-global/bin`,
    `${home}/.yarn/bin`, `${home}/.bun/bin`, `${home}/.deno/bin`, `${home}/.cargo/bin`,
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin',
  ];
};
const commandExists = async (cmd) => {
  const safe = String(cmd).replace(/[^a-zA-Z0-9_.-]/g, '');
  if (!safe) return false;
  const dirs = new Set([
    ...(process.env.PATH ? process.env.PATH.split(path.delimiter) : []),
    ...(await loginShellPath()).split(path.delimiter),
    ...knownBinDirs(),
  ].filter(Boolean));
  for (const dir of dirs) {
    try { fs.accessSync(path.join(dir, safe), fs.constants.X_OK); return true; } catch { /* keep looking */ }
  }
  return false;
};

// Resolve an executable to an ABSOLUTE path. node-pty spawns via posix_spawnp,
// whose PATH lookup ignores the well-known dirs a GUI-launched macOS app is
// missing — so `pty.spawn('kubectl', …)` fails with "posix_spawnp failed" even
// though Node's execFile/spawn (used by the REST calls) resolve it fine. Search
// the process PATH, the cached login-shell PATH, and the known dirs; fall back
// to the bare name so PATH lookup can still try.
const resolveBinSync = (cmd) => {
  const safe = String(cmd).replace(/[^a-zA-Z0-9_.-]/g, '');
  if (!safe) return cmd;
  const dirs = [
    ...(process.env.PATH ? process.env.PATH.split(path.delimiter) : []),
    ...(loginPathCache ? loginPathCache.split(path.delimiter) : []),
    ...knownBinDirs(),
  ].filter(Boolean);
  for (const dir of dirs) {
    const p = path.join(dir, safe);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* keep looking */ }
  }
  return cmd;
};
// Warm the login-shell PATH cache early so the first pod terminal can resolve
// kubectl from a shell-configured location too (knownBinDirs already covers the
// common Homebrew/local installs even before this resolves).
loginShellPath();
app.get('/api/ai-agents', async (req, res) => {
  const agents = await Promise.all(AI_AGENTS.map(async (a) => ({ id: a.id, name: a.name, command: a.command, desc: a.desc, install: a.install, installed: await commandExists(a.command) })));
  res.json({ agents });
});

// Launch the chosen agent in a *native* OS terminal window (rather than the
// in-app terminal panel) — the "Open AI tools in an external terminal" option.
// Writes a temp kubeconfig pinned to the app's current context, then opens the
// platform terminal running the agent CLI. macOS/Linux; best-effort.
app.post('/api/ai-agents/launch-external', (req, res) => {
  try {
    const { agentId, command: customCommand, prompt } = req.body || {};
    const info = AI_AGENTS.find((a) => a.id === agentId);
    // Built-in agents, or the user's own "Custom" command from Preferences.
    // Only the app's UI can reach this (UI token; MCP clients are refused), so
    // a custom command always comes from the user, not another local process.
    const command = info ? info.command : (req.authScope === 'ui' ? String(customCommand || '').replace(/[^a-zA-Z0-9_./\s-]/g, '').trim() : '');
    if (!command) return res.status(400).json({ error: 'Unknown AI agent' });

    // Temp kubeconfig with the app's in-memory current context.
    const kubeconfigPath = path.join(os.tmpdir(), `km-agent-${randomUUID()}.yaml`);
    fs.writeFileSync(kubeconfigPath, kubeConfig.exportConfig(), { mode: 0o600 });

    const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
    // Cluster-derived text: strip control characters before it goes in the script.
    const cleanPrompt = sanitizeText(String(prompt || ''));
    const launch = cleanPrompt ? `${command} ${shq(cleanPrompt)}` : command;
    // A small launcher script: pin the kubeconfig, print a banner, run the agent,
    // then keep the shell open so its output stays visible.
    const script = path.join(os.tmpdir(), `km-agent-${randomUUID()}.sh`);
    const body = [
      '#!/bin/bash',
      `export KUBECONFIG=${shq(kubeconfigPath)}`,
      `export KUBE_CONTEXT=${shq(currentContext || '')}`,
      `echo ${shq(`Cluster context: ${currentContext || '(default)'}`)}`,
      launch,
      `rm -f ${shq(kubeconfigPath)} ${shq(script)}`,
      'exec $SHELL -l',
    ].join('\n');
    fs.writeFileSync(script, body, { mode: 0o700 });

    if (process.platform === 'darwin') {
      execFile('open', ['-a', 'Terminal', script], (err) => { /* fire and forget */ });
    } else if (process.platform === 'linux') {
      // Try a few common terminal emulators.
      const term = ['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xterm'];
      const tryNext = (i) => {
        if (i >= term.length) return;
        execFile(term[i], ['-e', 'bash', script], (err) => { if (err) tryNext(i + 1); });
      };
      tryNext(0);
    } else {
      return res.status(400).json({ error: 'External terminal is only supported on macOS and Linux' });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to launch external terminal' });
  }
});

// ------------------------------------------------------------------
// Authentication / connectivity check
//
// /api/config/status only tells us the kubeconfig file *parsed*. It does not
// tell us whether the credentials actually work — a token can be expired, the
// API server unreachable, TLS untrusted, or an exec auth plugin (aws-iam-
// authenticator, gke-gcloud-auth-plugin, …) missing. This endpoint makes one
// lightweight authenticated call and classifies the outcome so the UI can show
// an actionable popup before loading the app.
// ------------------------------------------------------------------
const currentServerUrl = () => {
  try { return kubeConfig?.getCurrentCluster()?.server || null; } catch { return null; }
};

const classifyClusterError = (error) => {
  // client-node 2.0 throws ApiException with a numeric `.code` (HTTP status)
  // and a parsed `.body`; fetch network failures carry a string `.cause.code`.
  const num = (v) => (typeof v === 'number' ? v : undefined);
  const httpStatus = num(error?.code) ?? error?.statusCode ?? error?.response?.statusCode ?? num(error?.body?.code);
  const code = error?.cause?.code || (typeof error?.code === 'string' ? error.code : undefined);
  const msg = error?.body?.message || error?.body?.reason || error?.message || String(error);

  if (httpStatus === 401) {
    return {
      ok: false, reason: 'unauthorized',
      message: 'Authentication failed (HTTP 401). Your credentials were rejected. The token or client certificate may be expired or invalid.'
    };
  }
  if (httpStatus === 403) {
    // Credentials are valid; the user simply can't list namespaces. Still authenticated.
    return {
      ok: true, authenticated: true, reachable: true, limited: true,
      message: 'Authenticated, but this user has limited RBAC permissions.'
    };
  }
  const tlsCodes = ['CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID'];
  if (code && tlsCodes.includes(code)) {
    return { ok: false, reason: 'tls', message: `TLS certificate error (${code}) contacting the cluster API server.` };
  }
  if (code && ['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ECONNRESET'].includes(code)) {
    return { ok: false, reason: 'unreachable', message: `Cannot reach the cluster API server (${code}). Check the server URL, your VPN/network, or that the cluster is running.` };
  }
  if (code === 'ENOENT' || /exec plugin|no such file|ENOENT|not found|credential plugin/i.test(msg)) {
    return {
      ok: false, reason: 'exec-plugin',
      message: `Failed to run the kubeconfig auth plugin: ${msg}. Ensure the required CLI (e.g. aws-iam-authenticator, gke-gcloud-auth-plugin) is installed and on PATH.`
    };
  }
  return { ok: false, reason: 'error', message: msg };
};

const checkClusterAuth = async () => {
  if (!kubeConfig) return { ok: false, reason: 'no-config', message: 'No kubeconfig is loaded.' };
  const server = currentServerUrl();
  try {
    const core = kubeConfig.makeApiClient(k8s.CoreV1Api);
    // Lightweight authenticated request (limit=1). 200 ⇒ authenticated + reachable.
    await core.listNamespace({ limit: 1 });
    return { ok: true, authenticated: true, reachable: true, currentContext, server };
  } catch (error) {
    return { ...classifyClusterError(error), currentContext, server };
  }
};

// Always responds 200 with an `ok` flag so the client can render details
// (rather than having to catch an HTTP error).
app.get('/api/config/auth', async (req, res) => {
  try {
    res.json(await checkClusterAuth());
  } catch (error) {
    res.json({ ok: false, reason: 'error', message: error.message });
  }
});

const loadNamespaceData = (coreApi) => {
  const cacheKey = getCacheKey('namespaces', {});
  const cached = getCache(cacheKey);
  if (cached) return Promise.resolve({ data: cached, cacheHit: true });

  return runSingleFlight(cacheKey, async () => {
    const refreshed = getCache(cacheKey);
    if (refreshed) return { data: refreshed, cacheHit: true };
    const response = await coreApi.listNamespace();
    const items = response.items || [];
    const data = {
      namespaces: items.map(ns => ns.metadata.name),
      details: items.map(ns => ({
        name: ns.metadata.name,
        status: ns.status?.phase || 'Active',
        createdAt: ns.metadata.creationTimestamp,
        labels: ns.metadata.labels || {}
      }))
    };
    setCache(cacheKey, data, CACHE_TTL.namespaces);
    return { data, cacheHit: false };
  });
};

app.get('/api/namespaces', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const { data, cacheHit } = await loadNamespaceData(kubeConfig.makeApiClient(k8s.CoreV1Api));
    res.set('X-Cache', cacheHit ? 'HIT' : 'MISS');
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Overview only needs counts and Pod phases. Avoid serializing all workload
// objects (and the unrelated ConfigMaps, Secrets, PVCs, etc.) on the first view.
app.get('/api/resources/:namespace/overview', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });

    const { namespace } = req.params;
    const cacheKey = getCacheKey('resource-overview-summary', { namespace });
    const cached = getCache(cacheKey);
    if (cached) {
      res.set('X-Cache', 'HIT');
      return res.json(cached);
    }

    const result = await runSingleFlight(cacheKey, async () => {
      const cachedResult = getCache(cacheKey);
      if (cachedResult) return cachedResult;

      const coreApi = kubeConfig.makeApiClient(k8s.CoreV1Api);
      const appsApi = kubeConfig.makeApiClient(k8s.AppsV1Api);
      const empty = () => ({ items: [] });
      const list = (api, namespacedMethod, allNamespacesMethod) => namespace === 'all'
        ? api[allNamespacesMethod]()
        : api[namespacedMethod]({ namespace }).catch(empty);
      const [pods, deployments, statefulSets, daemonSets, services] = await Promise.all([
        namespace === 'all'
          ? listClusterPodsInFlight(coreApi).then((items) => ({ items }))
          : coreApi.listNamespacedPod({ namespace }).catch(empty),
        list(appsApi, 'listNamespacedDeployment', 'listDeploymentForAllNamespaces'),
        list(appsApi, 'listNamespacedStatefulSet', 'listStatefulSetForAllNamespaces'),
        list(appsApi, 'listNamespacedDaemonSet', 'listDaemonSetForAllNamespaces'),
        list(coreApi, 'listNamespacedService', 'listServiceForAllNamespaces')
      ]);

      const overviewByNamespace = {};
      const ensureNamespace = (name) => {
        if (!name) return null;
        if (!overviewByNamespace[name]) {
          overviewByNamespace[name] = {
            pods: { total: 0, phases: { Running: 0, Pending: 0, Succeeded: 0, Failed: 0, Unknown: 0 } },
            deployments: 0,
            statefulSets: 0,
            daemonSets: 0,
            services: 0
          };
        }
        return overviewByNamespace[name];
      };
      if (namespace !== 'all') ensureNamespace(namespace);
      for (const pod of pods.items || []) {
        const summary = ensureNamespace(pod.metadata?.namespace || namespace);
        if (!summary) continue;
        const phase = pod.status?.phase || 'Unknown';
        summary.pods.total++;
        summary.pods.phases[phase in summary.pods.phases ? phase : 'Unknown']++;
      }
      const addCounts = (response, key) => {
        for (const item of response.items || []) {
          const summary = ensureNamespace(item.metadata?.namespace || namespace);
          if (summary) summary[key]++;
        }
      };
      addCounts(deployments, 'deployments');
      addCounts(statefulSets, 'statefulSets');
      addCounts(daemonSets, 'daemonSets');
      addCounts(services, 'services');

      const data = { overviewByNamespace };
      setCache(cacheKey, data, CACHE_TTL.resources);
      return data;
    });
    res.set('X-Cache', 'MISS');
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/resources/:namespace', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });

    const namespace = req.params.namespace;
    const cacheKey = getCacheKey('resources', { namespace });

    // Check cache first
    const cachedData = getCache(cacheKey);
    if (cachedData) {
      res.set('X-Cache', 'HIT');
      return res.json(cachedData);
    }

    const resources = await runSingleFlight(cacheKey, async () => {
      const cached = getCache(cacheKey);
      if (cached) return cached;

      const coreApi = kubeConfig.makeApiClient(k8s.CoreV1Api);
      const appsApi = kubeConfig.makeApiClient(k8s.AppsV1Api);
      const netApi = kubeConfig.makeApiClient(k8s.NetworkingV1Api);
      const empty = () => ({ items: [] });

      // All in-process API calls for the Overview run concurrently.
      const list = (api, namespacedMethod, allNamespacesMethod) => namespace === 'all'
        ? api[allNamespacesMethod]()
        : api[namespacedMethod]({ namespace }).catch(empty);
      const [services, deployments, statefulSets, daemonSets, configMaps, secrets, serviceAccounts, ingresses, networkPolicies, pvcs] = await Promise.all([
        list(coreApi, 'listNamespacedService', 'listServiceForAllNamespaces'),
        list(appsApi, 'listNamespacedDeployment', 'listDeploymentForAllNamespaces'),
        list(appsApi, 'listNamespacedStatefulSet', 'listStatefulSetForAllNamespaces'),
        list(appsApi, 'listNamespacedDaemonSet', 'listDaemonSetForAllNamespaces'),
        list(coreApi, 'listNamespacedConfigMap', 'listConfigMapForAllNamespaces'),
        list(coreApi, 'listNamespacedSecret', 'listSecretForAllNamespaces'),
        list(coreApi, 'listNamespacedServiceAccount', 'listServiceAccountForAllNamespaces'),
        list(netApi, 'listNamespacedIngress', 'listIngressForAllNamespaces'),
        list(netApi, 'listNamespacedNetworkPolicy', 'listNetworkPolicyForAllNamespaces'),
        list(coreApi, 'listNamespacedPersistentVolumeClaim', 'listPersistentVolumeClaimForAllNamespaces')
      ]);

      const data = {
        services: services.items.map(item => formatResource(item, 'Service')),
        deployments: deployments.items.map(item => formatResource(item, 'Deployment')),
        statefulSets: statefulSets.items.map(item => formatResource(item, 'StatefulSet')),
        daemonSets: daemonSets.items.map(item => formatResource(item, 'DaemonSet')),
        configMaps: configMaps.items.map(item => formatResource(item, 'ConfigMap')),
        secrets: secrets.items.map(item => formatResource(item, 'Secret')),
        serviceAccounts: serviceAccounts.items.map(item => formatResource(item, 'ServiceAccount')),
        ingresses: ingresses.items.map(item => formatResource(item, 'Ingress')),
        networkPolicies: networkPolicies.items.map(item => formatResource(item, 'NetworkPolicy')),
        persistentVolumeClaims: pvcs.items.map(item => formatResource(item, 'PersistentVolumeClaim'))
      };
      setCache(cacheKey, data, CACHE_TTL.resources);
      return data;
    });
    res.set('X-Cache', 'MISS');
    res.json(resources);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

const NAMESPACED_RESOURCE_LOADERS = {
  pods: { api: k8s.CoreV1Api, method: 'listNamespacedPod', allMethod: 'listPodForAllNamespaces', kind: 'Pod' },
  services: { api: k8s.CoreV1Api, method: 'listNamespacedService', allMethod: 'listServiceForAllNamespaces', kind: 'Service' },
  deployments: { api: k8s.AppsV1Api, method: 'listNamespacedDeployment', allMethod: 'listDeploymentForAllNamespaces', kind: 'Deployment' },
  statefulSets: { api: k8s.AppsV1Api, method: 'listNamespacedStatefulSet', allMethod: 'listStatefulSetForAllNamespaces', kind: 'StatefulSet' },
  daemonSets: { api: k8s.AppsV1Api, method: 'listNamespacedDaemonSet', allMethod: 'listDaemonSetForAllNamespaces', kind: 'DaemonSet' },
  replicaSets: { api: k8s.AppsV1Api, method: 'listNamespacedReplicaSet', allMethod: 'listReplicaSetForAllNamespaces', kind: 'ReplicaSet' },
  replicationControllers: { api: k8s.CoreV1Api, method: 'listNamespacedReplicationController', allMethod: 'listReplicationControllerForAllNamespaces', kind: 'ReplicationController' },
  jobs: { api: k8s.BatchV1Api, method: 'listNamespacedJob', allMethod: 'listJobForAllNamespaces', kind: 'Job' },
  cronJobs: { api: k8s.BatchV1Api, method: 'listNamespacedCronJob', allMethod: 'listCronJobForAllNamespaces', kind: 'CronJob' },
  configMaps: { api: k8s.CoreV1Api, method: 'listNamespacedConfigMap', allMethod: 'listConfigMapForAllNamespaces', kind: 'ConfigMap' },
  secrets: { api: k8s.CoreV1Api, method: 'listNamespacedSecret', allMethod: 'listSecretForAllNamespaces', kind: 'Secret' },
  serviceAccounts: { api: k8s.CoreV1Api, method: 'listNamespacedServiceAccount', allMethod: 'listServiceAccountForAllNamespaces', kind: 'ServiceAccount' },
  ingresses: { api: k8s.NetworkingV1Api, method: 'listNamespacedIngress', allMethod: 'listIngressForAllNamespaces', kind: 'Ingress' },
  networkPolicies: { api: k8s.NetworkingV1Api, method: 'listNamespacedNetworkPolicy', allMethod: 'listNetworkPolicyForAllNamespaces', kind: 'NetworkPolicy' },
  persistentVolumeClaims: { api: k8s.CoreV1Api, method: 'listNamespacedPersistentVolumeClaim', allMethod: 'listPersistentVolumeClaimForAllNamespaces', kind: 'PersistentVolumeClaim' }
};

// Load one resource kind per request. In particular, Pods never wait for the
// other Kubernetes list calls made by the Overview endpoint.
app.get('/api/resources/:namespace/:resourceType', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });

    const { namespace, resourceType } = req.params;
    const loader = NAMESPACED_RESOURCE_LOADERS[resourceType];
    if (!loader) return res.status(404).json({ error: `Unsupported resource type: ${resourceType}` });

    const cacheKey = getCacheKey('resource-kind', { namespace, resourceType });
    const cachedData = getCache(cacheKey);
    if (cachedData) {
      res.set('X-Cache', 'HIT');
      return res.json(cachedData);
    }

    const result = await runSingleFlight(cacheKey, async () => {
      const cached = getCache(cacheKey);
      if (cached) return cached;
      const api = kubeConfig.makeApiClient(loader.api);
      const response = namespace === 'all' && resourceType === 'pods'
        ? { items: await listClusterPodsInFlight(api) }
        : namespace === 'all'
          ? await api[loader.allMethod]()
          : await api[loader.method]({ namespace });
      const data = { [resourceType]: (response.items || []).map(item => formatResource(item, loader.kind)) };
      setCache(cacheKey, data, CACHE_TTL.resources);
      return data;
    });
    res.set('X-Cache', 'MISS');
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Cluster-scoped storage: PersistentVolumes + StorageClasses (not per-namespace)
app.get('/api/storage', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });

    const cacheKey = getCacheKey('storage', {});
    const cachedData = getCache(cacheKey);
    if (cachedData) {
      res.set('X-Cache', 'HIT');
      return res.json(cachedData);
    }

    const coreApi = kubeConfig.makeApiClient(k8s.CoreV1Api);
    const storageApi = kubeConfig.makeApiClient(k8s.StorageV1Api);
    const empty = () => ({ items: [] });

    const [pvs, scs] = await Promise.all([
      coreApi.listPersistentVolume().catch(empty),
      storageApi.listStorageClass().catch(empty)
    ]);

    const result = {
      persistentVolumes: pvs.items.map(item => formatResource(item, 'PersistentVolume')),
      storageClasses: scs.items.map(item => formatResource(item, 'StorageClass'))
    };

    setCache(cacheKey, result, CACHE_TTL.resources);
    res.set('X-Cache', 'MISS');
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Access Control (RBAC): roles, bindings, cluster roles/bindings, service accounts
app.get('/api/rbac', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });

    const cacheKey = getCacheKey('rbac', {});
    const cachedData = getCache(cacheKey);
    if (cachedData) {
      res.set('X-Cache', 'HIT');
      return res.json(cachedData);
    }

    const rbac = kubeConfig.makeApiClient(k8s.RbacAuthorizationV1Api);
    const core = kubeConfig.makeApiClient(k8s.CoreV1Api);
    const empty = () => ({ items: [] });

    const [roles, roleBindings, clusterRoles, clusterRoleBindings, sas] = await Promise.all([
      rbac.listRoleForAllNamespaces().catch(empty),
      rbac.listRoleBindingForAllNamespaces().catch(empty),
      rbac.listClusterRole().catch(empty),
      rbac.listClusterRoleBinding().catch(empty),
      core.listServiceAccountForAllNamespaces().catch(empty)
    ]);

    const base = (i) => ({
      name: i.metadata.name,
      namespace: i.metadata.namespace || '-',
      createdAt: i.metadata.creationTimestamp
    });
    const binding = (i) => ({
      ...base(i),
      roleRef: i.roleRef ? `${i.roleRef.kind}/${i.roleRef.name}` : '-',
      subjects: (i.subjects || []).length
    });

    const result = {
      serviceAccounts: sas.items.map(i => ({ ...base(i), secrets: (i.secrets || []).length })),
      roles: roles.items.map(i => ({ ...base(i), rules: (i.rules || []).length })),
      roleBindings: roleBindings.items.map(binding),
      clusterRoles: clusterRoles.items.map(i => ({ ...base(i), rules: (i.rules || []).length })),
      clusterRoleBindings: clusterRoleBindings.items.map(binding)
    };

    setCache(cacheKey, result, CACHE_TTL.resources);
    res.set('X-Cache', 'MISS');
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/resource/:namespace/:kind/:name', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });

    const { namespace, kind, name } = req.params;

    let resource;
    try {
      switch(kind) {
        case 'Pod':
          resource = await kubeConfig.makeApiClient(k8s.CoreV1Api).readNamespacedPod({ name, namespace });
          break;
        case 'Service':
          resource = await kubeConfig.makeApiClient(k8s.CoreV1Api).readNamespacedService({ name, namespace });
          break;
        case 'Deployment':
          resource = await kubeConfig.makeApiClient(k8s.AppsV1Api).readNamespacedDeployment({ name, namespace });
          break;
        case 'StatefulSet':
          resource = await kubeConfig.makeApiClient(k8s.AppsV1Api).readNamespacedStatefulSet({ name, namespace });
          break;
        case 'DaemonSet':
          resource = await kubeConfig.makeApiClient(k8s.AppsV1Api).readNamespacedDaemonSet({ name, namespace });
          break;
        case 'ConfigMap':
          resource = await kubeConfig.makeApiClient(k8s.CoreV1Api).readNamespacedConfigMap({ name, namespace });
          break;
        case 'Secret':
          resource = await kubeConfig.makeApiClient(k8s.CoreV1Api).readNamespacedSecret({ name, namespace });
          break;
        case 'ServiceAccount':
          resource = await kubeConfig.makeApiClient(k8s.CoreV1Api).readNamespacedServiceAccount({ name, namespace });
          break;
        case 'Role':
          resource = await kubeConfig.makeApiClient(k8s.RbacAuthorizationV1Api).readNamespacedRole({ name, namespace });
          break;
        case 'RoleBinding':
          resource = await kubeConfig.makeApiClient(k8s.RbacAuthorizationV1Api).readNamespacedRoleBinding({ name, namespace });
          break;
        case 'ClusterRole':
          resource = await kubeConfig.makeApiClient(k8s.RbacAuthorizationV1Api).readClusterRole({ name });
          break;
        case 'ClusterRoleBinding':
          resource = await kubeConfig.makeApiClient(k8s.RbacAuthorizationV1Api).readClusterRoleBinding({ name });
          break;
        case 'Ingress':
          resource = await kubeConfig.makeApiClient(k8s.NetworkingV1Api).readNamespacedIngress({ name, namespace });
          break;
        case 'NetworkPolicy':
          resource = await kubeConfig.makeApiClient(k8s.NetworkingV1Api).readNamespacedNetworkPolicy({ name, namespace });
          break;
        case 'PersistentVolumeClaim':
          resource = await kubeConfig.makeApiClient(k8s.CoreV1Api).readNamespacedPersistentVolumeClaim({ name, namespace });
          break;
        case 'PersistentVolume':
          resource = await kubeConfig.makeApiClient(k8s.CoreV1Api).readPersistentVolume({ name });
          break;
        case 'StorageClass':
          resource = await kubeConfig.makeApiClient(k8s.StorageV1Api).readStorageClass({ name });
          break;
        default:
          return res.status(400).json({ error: 'Unsupported resource kind' });
      }
    } catch (apiError) {
      return res.status(404).json({ error: `Resource not found: ${apiError.message}` });
    }

    res.json(resource);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/logs/:namespace/:pod', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });

    const { namespace, pod } = req.params;
    const container = req.query.container || undefined;
    const tail = parseInt(req.query.tail) || undefined; // Get last N lines
    const timestamps = req.query.timestamps === 'true'; // prefix each line with an RFC3339 timestamp
    const cacheKey = getCacheKey('logs', { namespace, pod, container, tail, timestamps });

    // Check cache
    const cachedData = getCache(cacheKey);
    if (cachedData) {
      res.set('X-Cache', 'HIT');
      return res.json(cachedData);
    }

    const api = kubeConfig.makeApiClient(k8s.CoreV1Api);
    // client-node 2.0 returns the log body as a string directly.
    let logs = await api.readNamespacedPodLog({ name: pod, namespace, container, tailLines: tail, timestamps });

    if (Buffer.isBuffer(logs)) {
      logs = logs.toString('utf8');
    }

    logs = logs || 'No logs available';
    const result = { logs };

    setCache(cacheKey, result, CACHE_TTL.yaml);
    res.set('X-Cache', 'MISS');
    res.json(result);
  } catch (error) {
    console.error(`Failed to get logs for ${pod}/${namespace}:`, error.message);
    res.status(500).json({ error: `Failed to get logs: ${error.message}` });
  }
});

app.post('/api/exec', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });

    const { namespace, pod, command, container } = req.body;

    if (!namespace || !pod || !command) {
      return res.status(400).json({ error: 'Missing namespace, pod, or command' });
    }

    // Pass the command as a single argument to `sh -c` (no shell interpolation),
    // so quotes, pipes, redirects and special chars are handled safely.
    const args = kctl('exec', '-n', namespace, pod);
    if (container) args.push('-c', container);
    args.push('--', 'sh', '-c', command);

    const result = spawnSync('kubectl', args, {
      encoding: 'utf-8',
      maxBuffer: 10 * 1024 * 1024,
      timeout: 30000
    });

    if (result.error) {
      return res.json({ output: result.error.message, code: -1 });
    }
    const output = (result.stdout || '') + (result.stderr || '');
    res.json({ output, code: result.status == null ? 0 : result.status });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================================
// Port forwarding to local (kubectl port-forward svc/<name>)
// ============================================================
const portForwards = new Map(); // id -> { id, namespace, name, remotePort, localPort, proc, status, startedAt, error }
let pfCounter = 0;

app.post('/api/portforward', (req, res) => {
  if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
  const { namespace, name, remotePort } = req.body;
  const localPort = req.body.localPort ? parseInt(req.body.localPort, 10) : null;

  if (!namespace || !name || !remotePort) {
    return res.status(400).json({ error: 'Missing namespace, name, or remotePort' });
  }

  // No local port -> ":remote" lets kubectl pick a random free local port
  const portArg = localPort ? `${localPort}:${remotePort}` : `:${remotePort}`;
  const proc = spawn('kubectl', kctl('port-forward', '-n', namespace, `svc/${name}`, portArg));

  const id = `pf-${++pfCounter}`;
  const entry = { id, namespace, name, remotePort, localPort, proc, status: 'starting', startedAt: Date.now(), error: '' };
  portForwards.set(id, entry);

  let responded = false;
  const respond = (fn) => { if (!responded) { responded = true; fn(); } };

  const timer = setTimeout(() => {
    respond(() => res.status(504).json({ error: 'Timed out starting port-forward' }));
    try { proc.kill(); } catch (e) {}
    portForwards.delete(id);
  }, 10000);

  proc.stdout.on('data', (data) => {
    const m = data.toString().match(/Forwarding from 127\.0\.0\.1:(\d+)/);
    if (m) {
      entry.localPort = parseInt(m[1], 10);
      entry.status = 'active';
      clearTimeout(timer);
      respond(() => res.json({ id, namespace, name, remotePort, localPort: entry.localPort, status: 'active', startedAt: entry.startedAt }));
    }
  });
  proc.stderr.on('data', (data) => { entry.error += data.toString(); });
  proc.on('exit', (code) => {
    entry.status = 'stopped';
    clearTimeout(timer);
    respond(() => res.status(500).json({ error: (entry.error || `port-forward exited (code ${code})`).trim() }));
  });
  proc.on('error', (err) => {
    entry.status = 'error';
    clearTimeout(timer);
    respond(() => res.status(500).json({ error: err.message }));
  });
});

app.get('/api/portforward', (req, res) => {
  const forwards = Array.from(portForwards.values())
    .filter(f => f.status === 'active')
    .map(({ id, namespace, name, remotePort, localPort, status, startedAt }) =>
      ({ id, namespace, name, remotePort, localPort, status, startedAt }));
  res.json({ forwards });
});

app.delete('/api/portforward/:id', (req, res) => {
  const entry = portForwards.get(req.params.id);
  if (!entry) return res.status(404).json({ error: 'Port-forward not found' });
  try { entry.proc.kill(); } catch (e) {}
  portForwards.delete(req.params.id);
  res.json({ success: true });
});

// Kill all forwards when the server shuts down
const killAllForwards = () => {
  for (const entry of portForwards.values()) {
    try { entry.proc.kill(); } catch (e) {}
  }
};
process.on('exit', killAllForwards);
process.on('SIGINT', () => { killAllForwards(); process.exit(0); });
process.on('SIGTERM', () => { killAllForwards(); process.exit(0); });

app.get('/api/yaml/:namespace/:kind/:name', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });

    const { namespace, kind, name } = req.params;

    let resource;
    try {
      switch(kind) {
        case 'pod':
          resource = await kubeConfig.makeApiClient(k8s.CoreV1Api).readNamespacedPod({ name, namespace });
          break;
        case 'service':
          resource = await kubeConfig.makeApiClient(k8s.CoreV1Api).readNamespacedService({ name, namespace });
          break;
        case 'deployment':
          resource = await kubeConfig.makeApiClient(k8s.AppsV1Api).readNamespacedDeployment({ name, namespace });
          break;
        case 'statefulSet':
          resource = await kubeConfig.makeApiClient(k8s.AppsV1Api).readNamespacedStatefulSet({ name, namespace });
          break;
        case 'daemonSet':
          resource = await kubeConfig.makeApiClient(k8s.AppsV1Api).readNamespacedDaemonSet({ name, namespace });
          break;
        case 'configMap':
          resource = await kubeConfig.makeApiClient(k8s.CoreV1Api).readNamespacedConfigMap({ name, namespace });
          break;
        case 'secret':
          resource = await kubeConfig.makeApiClient(k8s.CoreV1Api).readNamespacedSecret({ name, namespace });
          break;
        case 'serviceAccount':
          resource = await kubeConfig.makeApiClient(k8s.CoreV1Api).readNamespacedServiceAccount({ name, namespace });
          break;
        case 'role':
          resource = await kubeConfig.makeApiClient(k8s.RbacAuthorizationV1Api).readNamespacedRole({ name, namespace });
          break;
        case 'roleBinding':
          resource = await kubeConfig.makeApiClient(k8s.RbacAuthorizationV1Api).readNamespacedRoleBinding({ name, namespace });
          break;
        case 'clusterRole':
          resource = await kubeConfig.makeApiClient(k8s.RbacAuthorizationV1Api).readClusterRole({ name });
          break;
        case 'clusterRoleBinding':
          resource = await kubeConfig.makeApiClient(k8s.RbacAuthorizationV1Api).readClusterRoleBinding({ name });
          break;
        case 'ingress':
          resource = await kubeConfig.makeApiClient(k8s.NetworkingV1Api).readNamespacedIngress({ name, namespace });
          break;
        case 'networkPolicy':
          resource = await kubeConfig.makeApiClient(k8s.NetworkingV1Api).readNamespacedNetworkPolicy({ name, namespace });
          break;
        case 'persistentVolumeClaim':
          resource = await kubeConfig.makeApiClient(k8s.CoreV1Api).readNamespacedPersistentVolumeClaim({ name, namespace });
          break;
        case 'persistentVolume':
          resource = await kubeConfig.makeApiClient(k8s.CoreV1Api).readPersistentVolume({ name });
          break;
        case 'storageClass':
          resource = await kubeConfig.makeApiClient(k8s.StorageV1Api).readStorageClass({ name });
          break;
        default:
          return res.status(400).json({ error: 'Unsupported resource kind' });
      }
    } catch (apiError) {
      return res.status(404).json({ error: `Resource not found: ${apiError.message}` });
    }

    const yamlString = yaml.dump(resource, { indent: 2 });
    res.json({ yaml: yamlString });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ------------------------------------------------------------------
// Resource write operations (edit/apply, delete, scale, rollout restart).
// These shell out to kubectl so a single code path works for every kind.
// The camelCase resourceType lowercases to a valid kubectl resource name
// (statefulSet → statefulset, configMap → configmap, …).
// ------------------------------------------------------------------
const CLUSTER_SCOPED_KINDS = new Set([
  'persistentvolume', 'storageclass', 'clusterrole', 'clusterrolebinding',
  'node', 'namespace', 'customresourcedefinition',
]);

// Run kubectl, optionally piping `input` to stdin (for `apply -f -`).
// Always target the app's *selected* context — the app switches context
// in-memory (kubeConfig.setCurrentContext), which the on-disk kubeconfig
// kubectl reads by default does NOT reflect. Without --context, kubectl would
// operate on whatever context is current on disk (a different cluster).
const runKubectl = (args, input, timeoutMs = 25000) => new Promise((resolve, reject) => {
  const context = getActiveContext();
  const ctxArgs = context ? ['--context', context] : [];
  const child = spawn('kubectl', [...ctxArgs, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '';
  const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('kubectl timed out')); }, timeoutMs);
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { err += d; });
  child.on('error', (error) => { clearTimeout(timer); reject(error); });
  child.on('close', (code) => {
    clearTimeout(timer);
    if (code === 0) resolve(out.trim());
    else reject(new Error((err || out || `kubectl exited ${code}`).trim()));
  });
  if (input != null) { child.stdin.write(input); child.stdin.end(); }
});

const nsArgs = (kind, namespace) =>
  (!namespace || namespace === '-' || CLUSTER_SCOPED_KINDS.has(kind)) ? [] : ['-n', namespace];

// Apply edited YAML (create-or-update). Body: { yaml }
app.put('/api/yaml/:namespace/:kind/:name', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const { yaml: yamlText } = req.body || {};
    if (!yamlText || !yamlText.trim()) return res.status(400).json({ error: 'Empty YAML' });
    // validate it parses before sending to the cluster
    try { yaml.load(yamlText); } catch (e) { return res.status(400).json({ error: `Invalid YAML: ${e.message}` }); }
    const out = await runKubectl(['apply', '-f', '-'], yamlText);
    cache.clear();
    res.json({ success: true, message: out || 'Applied' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Apply arbitrary YAML by content (no resource in the path). Used by the MCP
// apply_yaml tool. Body: { yaml }
app.post('/api/apply', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const { yaml: yamlText } = req.body || {};
    if (!yamlText || !yamlText.trim()) return res.status(400).json({ error: 'Empty YAML' });
    try { yaml.load(yamlText); } catch (e) { return res.status(400).json({ error: `Invalid YAML: ${e.message}` }); }
    const out = await runKubectl(['apply', '-f', '-'], yamlText);
    cache.clear();
    res.json({ success: true, message: out || 'Applied' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete a resource
app.delete('/api/resource/:namespace/:kind/:name', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const { namespace, kind, name } = req.params;
    const k = kind.toLowerCase();
    const out = await runKubectl(['delete', k, name, ...nsArgs(k, namespace)]);
    cache.clear();
    res.json({ success: true, message: out || `${name} deleted` });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Scale a workload. Body: { replicas }
app.post('/api/scale/:namespace/:kind/:name', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const { namespace, kind, name } = req.params;
    const replicas = parseInt(req.body?.replicas, 10);
    if (Number.isNaN(replicas) || replicas < 0) return res.status(400).json({ error: 'Invalid replicas' });
    const k = kind.toLowerCase();
    const out = await runKubectl(['scale', k, name, `--replicas=${replicas}`, ...nsArgs(k, namespace)]);
    cache.clear();
    res.json({ success: true, message: out || `Scaled to ${replicas}` });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Rollout-restart a workload
app.post('/api/restart/:namespace/:kind/:name', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const { namespace, kind, name } = req.params;
    const k = kind.toLowerCase();
    const out = await runKubectl(['rollout', 'restart', k, name, ...nsArgs(k, namespace)]);
    cache.clear();
    res.json({ success: true, message: out || 'Restart triggered' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/events/:namespace?', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });

    const { namespace } = req.params;
    const page = parseInt(req.query.page) || 1;
    const limit = Math.min(parseInt(req.query.limit) || 50, 100); // Max 100 per page
    const cacheKey = getCacheKey('events', { namespace, page, limit });

    // Check cache
    const cachedData = getCache(cacheKey);
    if (cachedData) {
      res.set('X-Cache', 'HIT');
      return res.json(cachedData);
    }

    const coreApi = kubeConfig.makeApiClient(k8s.CoreV1Api);

    try {
      let response;
      if (namespace && namespace !== 'all') {
        response = await coreApi.listNamespacedEvent({ namespace });
      } else {
        response = await coreApi.listEventForAllNamespaces();
      }

      const events = response.items.map(event => ({
        message: event.message,
        namespace: event.metadata.namespace,
        type: event.type,
        reason: event.reason,
        involvedObject: event.involvedObject.kind + '/' + event.involvedObject.name,
        source: event.source.component || event.source.host,
        count: event.count,
        firstTimestamp: event.firstTimestamp,
        lastTimestamp: event.lastTimestamp,
        age: Math.floor((new Date() - new Date(event.lastTimestamp)) / 1000)
      }));

      // Sort by lastTimestamp descending (newest first)
      events.sort((a, b) => new Date(b.lastTimestamp) - new Date(a.lastTimestamp));

      // Pagination
      const total = events.length;
      const start = (page - 1) * limit;
      const paginatedEvents = events.slice(start, start + limit);

      const result = {
        events: paginatedEvents,
        pagination: {
          page,
          limit,
          total,
          pages: Math.ceil(total / limit)
        }
      };

      setCache(cacheKey, result, CACHE_TTL.events);
      res.set('X-Cache', 'MISS');
      res.json(result);
    } catch (error) {
      res.json({ events: [], pagination: { page, limit, total: 0, pages: 0 } });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

function formatNode(item) {
  const conditions = item.status?.conditions || [];
  const readyCondition = conditions.find(c => c.type === 'Ready');
  const isReady = readyCondition?.status === 'True';

  const labels = item.metadata?.labels || {};
  const roles = Object.keys(labels)
    .filter(key => key.startsWith('node-role.kubernetes.io/'))
    .map(key => key.replace('node-role.kubernetes.io/', ''))
    .filter(Boolean);

  const addresses = item.status?.addresses || [];
  const internalIp = addresses.find(a => a.type === 'InternalIP')?.address || '-';
  const externalIp = addresses.find(a => a.type === 'ExternalIP')?.address || '-';

  const taints = item.spec?.taints || [];

  return {
    name: item.metadata.name,
    status: isReady ? 'Ready' : 'NotReady',
    roles: roles.length > 0 ? roles.join(', ') : 'worker',
    labels,
    taintList: taints,
    serverType: labels['node.kubernetes.io/instance-type'] || labels['beta.kubernetes.io/instance-type'] || '-',
    version: item.status?.nodeInfo?.kubeletVersion || '-',
    os: item.status?.nodeInfo?.osImage || '-',
    kernelVersion: item.status?.nodeInfo?.kernelVersion || '-',
    containerRuntime: item.status?.nodeInfo?.containerRuntimeVersion || '-',
    internalIp,
    externalIp,
    cpuCapacity: item.status?.capacity?.cpu || '-',
    memoryCapacity: item.status?.capacity?.memory || '-',
    cpuAllocatable: item.status?.allocatable?.cpu || '-',
    memoryAllocatable: item.status?.allocatable?.memory || '-',
    createdAt: item.metadata.creationTimestamp,
    unschedulable: !!item.spec?.unschedulable,
    taints: taints.length
  };
}

app.get('/api/nodes', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });

    const cacheKey = getCacheKey('nodes', {});
    const cachedData = getCache(cacheKey);
    if (cachedData) {
      res.set('X-Cache', 'HIT');
      return res.json(cachedData);
    }

    const response = await kubeConfig.makeApiClient(k8s.CoreV1Api).listNode();
    const nodes = (response.items || []).map(formatNode);
    const result = { nodes };

    setCache(cacheKey, result, CACHE_TTL.resources);
    res.set('X-Cache', 'MISS');
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

function formatPodForNode(item) {
  const containerStatuses = item.status?.containerStatuses || [];
  const readyCount = containerStatuses.filter(c => c.ready).length;
  const restarts = containerStatuses.reduce((sum, c) => sum + (c.restartCount || 0), 0);

  return {
    name: item.metadata.name,
    namespace: item.metadata.namespace,
    status: item.status?.phase || 'Unknown',
    ready: `${readyCount}/${containerStatuses.length}`,
    restarts,
    createdAt: item.metadata.creationTimestamp
  };
}

app.get('/api/nodes/:name/pods', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });

    const { name } = req.params;
    const cacheKey = getCacheKey('node-pods', { name });

    const cachedData = getCache(cacheKey);
    if (cachedData) {
      res.set('X-Cache', 'HIT');
      return res.json(cachedData);
    }

    const coreApi = kubeConfig.makeApiClient(k8s.CoreV1Api);
    const items = [];
    let continuation = '';
    do {
      const page = await coreApi.listPodForAllNamespaces({
        fieldSelector: `spec.nodeName=${name}`,
        limit: 5000,
        ...(continuation ? { _continue: continuation } : {})
      });
      items.push(...(page.items || []));
      continuation = page.metadata?._continue || '';
    } while (continuation);
    const pods = items.map(formatPodForNode);
    const result = { pods };

    setCache(cacheKey, result, CACHE_TTL.resources);
    res.set('X-Cache', 'MISS');
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

const isValidNodeName = (name) => typeof name === 'string'
  && name.length <= 253
  && /^(?=.{1,253}$)[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?)*$/.test(name);

app.post('/api/nodes/:name/cordon', async (req, res) => {
  const { name } = req.params;
  if (!isValidNodeName(name)) return res.status(400).json({ error: 'Invalid node name' });
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const out = await runKubectl(['cordon', name]);
    cache.clear();
    res.json({ success: true, message: out || `Node ${name} cordoned` });
  } catch (error) {
    cache.clear();
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/nodes/:name/uncordon', async (req, res) => {
  const { name } = req.params;
  if (!isValidNodeName(name)) return res.status(400).json({ error: 'Invalid node name' });
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const out = await runKubectl(['uncordon', name]);
    cache.clear();
    res.json({ success: true, message: out || `Node ${name} uncordoned` });
  } catch (error) {
    cache.clear();
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/nodes/:name/drain', async (req, res) => {
  const { name } = req.params;
  if (!isValidNodeName(name)) return res.status(400).json({ error: 'Invalid node name' });
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const args = ['drain', name, '--ignore-daemonsets', '--timeout=5m'];
    if (req.body?.deleteEmptyDirData === true) args.push('--delete-emptydir-data');
    const out = await runKubectl(args, undefined, 330000);
    cache.clear();
    res.json({ success: true, message: out || `Node ${name} drained` });
  } catch (error) {
    // drain cordons the node before evicting pods; even a failed drain can
    // leave it unschedulable, so discard cached node state on both paths.
    cache.clear();
    res.status(500).json({ error: error.message });
  }
});

// ------------------------------------------------------------------
// Helm — read release storage directly via the Kubernetes API.
//
// Helm has no official JS SDK, but it persists each release revision as a
// Secret of type `helm.sh/release.v1` (labeled `owner=helm`) in the release's
// namespace. The `data.release` field is base64(gzip(json)) — and Kubernetes
// base64-encodes Secret data on top of that. Decoding it gives us everything
// `helm list` / `helm get values` / `helm get manifest` would return, with no
// CLI dependency.
// ------------------------------------------------------------------
const HELM_RELEASE_MAGIC_GZIP = [0x1f, 0x8b, 0x08];

// Decode a Helm release Secret into the stored release object.
const decodeHelmRelease = (secret) => {
  const encoded = secret?.data?.release;
  if (!encoded) return null;
  try {
    // Layer 1: Kubernetes returns Secret data base64-encoded → the Helm blob.
    let buf = Buffer.from(encoded, 'base64');
    // Layer 2: Helm itself base64-encodes gzip(json).
    buf = Buffer.from(buf.toString('utf-8'), 'base64');
    // Helm gzips by default (magic 0x1f 0x8b 0x08); older/plain blobs are raw JSON.
    if (buf.length >= 3 &&
        buf[0] === HELM_RELEASE_MAGIC_GZIP[0] &&
        buf[1] === HELM_RELEASE_MAGIC_GZIP[1] &&
        buf[2] === HELM_RELEASE_MAGIC_GZIP[2]) {
      buf = zlib.gunzipSync(buf);
    }
    return JSON.parse(buf.toString('utf-8'));
  } catch (error) {
    console.error(`Error decoding helm release ${secret?.metadata?.name}: ${error.message}`);
    return null;
  }
};

// List all Helm release Secrets, optionally scoped to a namespace.
const listHelmReleaseSecrets = async (namespace) => {
  const core = kubeConfig.makeApiClient(k8s.CoreV1Api);
  const labelSelector = 'owner=helm';
  const resp = namespace
    ? await core.listNamespacedSecret({ namespace, labelSelector })
    : await core.listSecretForAllNamespaces({ labelSelector });
  return resp.items || [];
};

// Decode + keep only the latest revision per (namespace, name).
const latestHelmReleases = (secrets) => {
  const latest = new Map();
  for (const secret of secrets) {
    const rel = decodeHelmRelease(secret);
    if (!rel) continue;
    const key = `${rel.namespace}/${rel.name}`;
    const prev = latest.get(key);
    if (!prev || (rel.version || 0) > (prev.version || 0)) {
      latest.set(key, rel);
    }
  }
  return [...latest.values()];
};

// Find the latest revision of one named release (for values/manifest lookups).
const getLatestHelmRelease = async (namespace, name) => {
  const secrets = await listHelmReleaseSecrets(namespace);
  const releases = latestHelmReleases(secrets).filter(r => r.name === name);
  return releases[0] || null;
};

app.get('/api/helm/releases', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });

    const cacheKey = getCacheKey('helm-releases', {});
    const cachedData = getCache(cacheKey);
    if (cachedData) {
      res.set('X-Cache', 'HIT');
      return res.json(cachedData);
    }

    const secrets = await listHelmReleaseSecrets();
    const releases = latestHelmReleases(secrets);

    const result = {
      releases: releases.map(r => {
        const chartMeta = r.chart?.metadata || {};
        return {
          name: r.name,
          namespace: r.namespace,
          revision: String(r.version ?? ''),
          updated: r.info?.last_deployed || r.info?.first_deployed || '',
          status: r.info?.status || '',
          chart: chartMeta.name ? `${chartMeta.name}-${chartMeta.version}` : '',
          appVersion: chartMeta.appVersion || ''
        };
      })
    };

    setCache(cacheKey, result, CACHE_TTL.resources);
    res.set('X-Cache', 'MISS');
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: `Failed to list helm releases: ${error.message}` });
  }
});

app.get('/api/helm/releases/:namespace/:name/values', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });

    const { namespace, name } = req.params;
    const release = await getLatestHelmRelease(namespace, name);
    if (!release) return res.status(404).json({ error: `Release ${name} not found in ${namespace}` });

    // `helm get values` returns the user-supplied values (release.config).
    const values = release.config || {};
    const output = Object.keys(values).length ? yaml.dump(values) : '{}\n';
    res.json({ yaml: output });
  } catch (error) {
    res.status(500).json({ error: `Failed to get values: ${error.message}` });
  }
});

app.get('/api/helm/releases/:namespace/:name/manifest', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });

    const { namespace, name } = req.params;
    const release = await getLatestHelmRelease(namespace, name);
    if (!release) return res.status(404).json({ error: `Release ${name} not found in ${namespace}` });

    res.json({ yaml: release.manifest || '' });
  } catch (error) {
    res.status(500).json({ error: `Failed to get manifest: ${error.message}` });
  }
});

// ---------------------------------------------------------------------------
// Helm chart search & install
//
// The reads above decode Helm's release Secrets straight from the Kubernetes
// API, with no helm binary. Installing a chart needs Helm's templating engine,
// so the install path shells out to `helm` — resolved from the app-bundled
// bin/ first (scripts/fetch-helm.mjs), then PATH. Search is pure HTTPS to
// Artifact Hub (see lib/artifacthub.mjs) and needs no binary at all.
// ---------------------------------------------------------------------------
const HELM_NAME = process.platform === 'win32' ? 'helm.exe' : 'helm';
let _helmBin = null;
const helmBin = () => {
  if (_helmBin) return _helmBin;
  const candidates = [
    process.env.HELM_BIN,
    path.join(__dirname, 'bin', HELM_NAME),
    process.resourcesPath && path.join(process.resourcesPath, 'bin', HELM_NAME),
  ].filter(Boolean);
  for (const p of candidates) { try { if (fs.existsSync(p)) { _helmBin = p; return _helmBin; } } catch { /* keep looking */ } }
  _helmBin = resolveBinSync('helm'); // fall back to PATH (absolute if found)
  return _helmBin;
};

// helm accepts --kube-context to pin the app's current context, mirroring kctl().
const helmCtx = (...args) => {
  const context = getActiveContext();
  return context ? ['--kube-context', context, ...args] : args;
};

// DNS-1123-style validation for the release/namespace/repo names we hand to helm.
const isHelmName = (s) => typeof s === 'string' && /^[a-z0-9]([-a-z0-9]{0,251}[a-z0-9])?$/.test(s);
// A chart's own name may include dots (e.g. an OCI path segment); keep it strict but permit them.
const isChartName = (s) => typeof s === 'string' && /^[a-zA-Z0-9._-]{1,253}$/.test(s);
const isVersion = (s) => s === undefined || s === '' || (typeof s === 'string' && /^[a-zA-Z0-9._+-]{1,64}$/.test(s));

// Is helm available (bundled or on PATH)? Reports its version for the UI.
app.get('/api/helm/available', async (req, res) => {
  try {
    const { stdout } = await execFileAsync(helmBin(), ['version', '--short'], { encoding: 'utf-8', timeout: 8000 });
    res.json({ installed: true, version: stdout.trim() });
  } catch {
    res.json({ installed: false, version: null });
  }
});

// Search Artifact Hub for Helm charts.
app.get('/api/helm/charts/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ charts: [] });
  try {
    const charts = await searchCharts(q, { limit: Number(req.query.limit) || 24 });
    res.json({ charts });
  } catch (error) {
    res.status(502).json({ error: `Chart search failed: ${error.message}` });
  }
});

// List available versions for a chart (repo name + chart name from a result).
app.get('/api/helm/charts/versions', async (req, res) => {
  const repo = String(req.query.repo || '').trim();
  const chart = String(req.query.chart || '').trim();
  if (!repo || !chart) return res.status(400).json({ error: 'repo and chart are required' });
  try {
    res.json({ versions: await chartVersions(repo, chart) });
  } catch (error) {
    res.status(502).json({ error: `Version lookup failed: ${error.message}` });
  }
});

// Shared driver for `helm upgrade [--install]`. Installing a fresh release and
// upgrading/downgrading an existing one differ only in a couple of flags:
//   install → `upgrade --install … --create-namespace`
//   upgrade → `upgrade …` (optionally `--reuse-values` to keep current values)
// `verb` is used only in error text ("Install failed" / "Upgrade failed").
async function runHelmDeploy(req, res, { install, verb }) {
  if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
  const { repoName, repoUrl, chart, version, releaseName, namespace = 'default', values, reuseValues } = req.body || {};

  // Validate everything we splice into the helm argv (execFile → no shell, but
  // we still reject malformed names so helm gets clean input).
  if (!isHelmName(repoName)) return res.status(400).json({ error: 'Invalid repository name' });
  if (!isChartName(chart)) return res.status(400).json({ error: 'Invalid chart name' });
  if (!isHelmName(releaseName)) return res.status(400).json({ error: 'Invalid release name (use lowercase letters, digits and dashes)' });
  if (!isHelmName(namespace)) return res.status(400).json({ error: 'Invalid namespace' });
  if (!isVersion(version)) return res.status(400).json({ error: 'Invalid version' });
  try { new URL(repoUrl); } catch { return res.status(400).json({ error: 'Invalid repository URL' }); }
  if (!/^https?:\/\//i.test(repoUrl)) return res.status(400).json({ error: 'Repository URL must be http(s)' });

  const bin = helmBin();
  // Confirm helm is actually runnable before we start mutating repo config.
  try {
    await execFileAsync(bin, ['version', '--short'], { timeout: 8000 });
  } catch {
    return res.status(501).json({ error: 'Helm is not available on the server. Install Helm to enable chart installs.' });
  }

  let valuesFile = null;
  try {
    // 1. Register the repo (idempotent; --force-update refreshes a changed URL).
    await execFileAsync(bin, ['repo', 'add', repoName, repoUrl, '--force-update'], { encoding: 'utf-8', timeout: 60000 });
    // 2. Refresh the repo index so the requested version resolves.
    await execFileAsync(bin, ['repo', 'update', repoName], { encoding: 'utf-8', timeout: 60000 });

    const args = helmCtx('upgrade', ...(install ? ['--install'] : []), releaseName, `${repoName}/${chart}`,
      '--namespace', namespace, ...(install ? ['--create-namespace'] : []));
    if (version) args.push('--version', version);

    // 3. Values handling. If the caller supplied values, validate + pass with -f.
    // Otherwise, a plain `helm upgrade` resets values to chart defaults — so for
    // an upgrade with no new values we reuse the release's current values.
    if (typeof values === 'string' && values.trim() && values.trim() !== '{}') {
      try { yaml.load(values); } catch (e) { return res.status(400).json({ error: `Values are not valid YAML: ${e.message}` }); }
      valuesFile = path.join(os.tmpdir(), `km-helm-values-${randomUUID()}.yaml`);
      fs.writeFileSync(valuesFile, values, { mode: 0o600 });
      args.push('-f', valuesFile);
    } else if (!install && reuseValues) {
      args.push('--reuse-values');
    }

    const { stdout } = await execFileAsync(bin, args, { encoding: 'utf-8', maxBuffer: 16 * 1024 * 1024, timeout: 300000 });
    cache.delete(getCacheKey('helm-releases', {})); // surface the change on the next list.
    res.json({ ok: true, output: stdout, release: releaseName, namespace });
  } catch (error) {
    const detail = (error.stderr || error.message || '').toString().trim();
    res.status(500).json({ error: `${verb} failed: ${detail}` });
  } finally {
    if (valuesFile) { try { fs.unlinkSync(valuesFile); } catch { /* best effort */ } }
  }
}

// Install a chart into the current cluster (creates the namespace if missing).
app.post('/api/helm/install', (req, res) => runHelmDeploy(req, res, { install: true, verb: 'Install' }));

// Upgrade or downgrade an existing release to a different chart version and/or
// values. Same chart/repo, new --version; values are reused unless overridden.
app.post('/api/helm/upgrade', (req, res) => runHelmDeploy(req, res, { install: false, verb: 'Upgrade' }));

const CRD_JSONPATH = '{range .items[*]}{.metadata.name}{"\\t"}{.spec.group}{"\\t"}{.spec.names.kind}{"\\t"}{.spec.names.plural}{"\\t"}{.spec.names.singular}{"\\t"}{.spec.scope}{"\\t"}{.metadata.creationTimestamp}{"\\t"}{.spec.versions[?(@.storage==true)].name}{"\\n"}{end}';

const fetchCrdsWithKubectl = async () => {
  try {
    // execFile (no shell) + async so we never block the event loop
    const { stdout: output } = await execFileAsync(
      'kubectl',
      kctl('get', 'crds', '-o', `jsonpath=${CRD_JSONPATH}`),
      { encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024, timeout: 15000 }
    );
    return output
      .split('\n')
      .filter(Boolean)
      .map(line => {
        const [name, group, kind, plural, singular, scope, createdAt, version] = line.split('\t');
        return { name, group, kind, plural, singular, scope, createdAt, version: version || '-' };
      });
  } catch (error) {
    console.error(`Error fetching CRDs: ${error.message}`);
    return [];
  }
};

app.get('/api/customresources', async (req, res) => {
  try {
    const cacheKey = getCacheKey('crds', {});
    const cachedData = getCache(cacheKey);
    if (cachedData) {
      res.set('X-Cache', 'HIT');
      return res.json(cachedData);
    }

    const crds = await fetchCrdsWithKubectl();
    const result = { crds };

    setCache(cacheKey, result, CACHE_TTL.namespaces);
    res.set('X-Cache', 'MISS');
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// A custom resource type, as kubectl's `<plural>.<version>.<group>`. Each part
// must be a plain Kubernetes name so the joined string is exactly one type.
const CR_GROUP = /^[a-z0-9](?:[-a-z0-9.]{0,251}[a-z0-9])?$/;
const CR_VERSION = /^v[0-9]+[a-z0-9]{0,30}$/;
const CR_PLURAL = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const CR_NAME = /^[A-Za-z0-9](?:[-A-Za-z0-9_.:@]{0,251}[A-Za-z0-9])?$/;
const isCrType = ({ group, version, plural }) => CR_GROUP.test(group) && CR_VERSION.test(version) && CR_PLURAL.test(plural);

app.get('/api/customresources/:group/:version/:plural', async (req, res) => {
  try {
    const { group, version, plural } = req.params;
    if (!isCrType(req.params)) return res.status(400).json({ error: 'Invalid custom resource type', items: [] });
    const cacheKey = getCacheKey('cr-instances', { group, version, plural });

    const cachedData = getCache(cacheKey);
    if (cachedData) {
      res.set('X-Cache', 'HIT');
      return res.json(cachedData);
    }

    // execFile (no shell) + async so a slow/large CR list never blocks the event loop
    const { stdout: output } = await execFileAsync(
      'kubectl',
      kctl('get', `${plural}.${version}.${group}`, '-A', '-o', 'json'),
      { encoding: 'utf-8', maxBuffer: 20 * 1024 * 1024, timeout: 20000 }
    );
    const data = JSON.parse(output);
    const items = (data.items || []).map(item => ({
      name: item.metadata.name,
      namespace: item.metadata.namespace || '-',
      createdAt: item.metadata.creationTimestamp
    }));

    const result = { items };
    setCache(cacheKey, result, CACHE_TTL.resources);
    res.set('X-Cache', 'MISS');
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message, items: [] });
  }
});

// Full YAML for a single custom-resource instance
app.get('/api/customresource/:group/:version/:plural/:name', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const { group, version, plural, name } = req.params;
    const namespace = req.query.namespace;
    if (!isCrType(req.params) || !CR_NAME.test(name)) return res.status(400).json({ error: 'Invalid custom resource' });
    if (namespace && namespace !== '-' && !K8S_NAMESPACE.test(String(namespace))) return res.status(400).json({ error: 'Invalid namespace' });

    const args = kctl('get', `${plural}.${version}.${group}`, name);
    if (namespace && namespace !== '-') args.push('-n', namespace);
    args.push('-o', 'yaml');

    // async execFile (no shell) so a single-resource fetch never blocks the event loop
    const { stdout } = await execFileAsync('kubectl', args, {
      encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024, timeout: 15000
    });
    res.json({ yaml: stdout || '' });
  } catch (error) {
    const msg = (error.stderr || error.message || 'Failed to get resource').trim();
    res.status(500).json({ error: msg });
  }
});

// ------------------------------------------------------------------
// ArgoCD (GitOps). Detected via the applications.argoproj.io CRD; if present the
// UI shows an ArgoCD view. Applications are plain CRs, so we read them with
// kubectl (context-aware) and parse the sync/health/source/destination fields.
// ------------------------------------------------------------------
const argoSource = (spec) => spec.source || (Array.isArray(spec.sources) ? spec.sources[0] : {}) || {};
const parseArgoApp = (a) => {
  const spec = a.spec || {}, st = a.status || {};
  const src = argoSource(spec);
  return {
    name: a.metadata?.name,
    namespace: a.metadata?.namespace,
    project: spec.project || 'default',
    syncStatus: st.sync?.status || 'Unknown',
    healthStatus: st.health?.status || 'Unknown',
    healthMessage: st.health?.message || '',
    repoURL: src.repoURL || '',
    path: src.path || src.chart || '',
    targetRevision: src.targetRevision || '',
    revision: (st.sync?.revision || '').slice(0, 7),
    multiSource: Array.isArray(spec.sources) && spec.sources.length > 1,
    destName: spec.destination?.name || '',
    destServer: spec.destination?.server || '',
    destNamespace: spec.destination?.namespace || '',
    resourceCount: (st.resources || []).length,
    operationPhase: st.operationState?.phase || '',
    autoSync: !!spec.syncPolicy?.automated,
    createdAt: a.metadata?.creationTimestamp,
    // extras for the properties panel + dashboard "recent activity"
    reconciledAt: st.reconciledAt || '',
    images: st.summary?.images || [],
    finalizers: a.metadata?.finalizers || [],
    controlledBy: (a.metadata?.ownerReferences || []).find(o => o.kind === 'ApplicationSet')?.name || '',
    lastOperation: st.operationState
      ? { phase: st.operationState.phase || '', message: st.operationState.message || '', finishedAt: st.operationState.finishedAt || st.operationState.startedAt || '' }
      : null,
  };
};

// ------------------------------------------------------------------
// Security Center — surfaces the Trivy Operator's report CRDs (image CVEs,
// config-audit / best-practice checks, and RBAC risk assessment). The operator
// (github.com/aquasecurity/trivy-operator) does the scanning in-cluster; we just
// read and aggregate its reports, so there's nothing extra to install app-side.
// ------------------------------------------------------------------
const TRIVY_GROUP = 'aquasecurity.github.io';
const TRIVY_VER = 'v1alpha1';
const co = () => kubeConfig.makeApiClient(k8s.CustomObjectsApi);

const listTrivy = async (plural, { cluster = false } = {}) => {
  try {
    // client-node 2.0 names the param `plural` on the cluster call but
    // `resourcePlural` on the all-namespaces one.
    const res = cluster
      ? await co().listClusterCustomObject({ group: TRIVY_GROUP, version: TRIVY_VER, plural })
      : await co().listCustomObjectForAllNamespaces({ group: TRIVY_GROUP, version: TRIVY_VER, resourcePlural: plural });
    return res.items || [];
  } catch (e) {
    if (e?.code === 404 || e?.statusCode === 404) return null; // CRD not installed
    throw e;
  }
};

// Trivy labels the report with the scanned resource it belongs to.
const trivyOwner = (r) => {
  const l = r.metadata?.labels || {};
  return {
    kind: l['trivy-operator.resource.kind'] || r.metadata?.ownerReferences?.[0]?.kind || '',
    name: l['trivy-operator.resource.name'] || r.metadata?.ownerReferences?.[0]?.name || r.metadata?.name || '',
    namespace: r.metadata?.namespace || '',
    container: l['trivy-operator.container.name'] || '',
  };
};
const sev = (s) => (s || 'UNKNOWN').toUpperCase();
const emptySummary = () => ({ CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 });
const sevTotalOf = (s = {}) => (s.CRITICAL || 0) + (s.HIGH || 0) + (s.MEDIUM || 0) + (s.LOW || 0) + (s.UNKNOWN || 0);
const addSummary = (into, s = {}) => {
  into.CRITICAL += s.criticalCount || 0; into.HIGH += s.highCount || 0;
  into.MEDIUM += s.mediumCount || 0; into.LOW += s.lowCount || 0; into.UNKNOWN += s.unknownCount || s.noneCount || 0;
  return into;
};

app.get('/api/security/status', async (req, res) => {
  if (!kubeConfig) return res.json({ installed: false });
  try {
    const api = kubeConfig.makeApiClient(k8s.ApiextensionsV1Api);
    const { items } = await api.listCustomResourceDefinition();
    const names = new Set(items.map((c) => c.metadata?.name));
    const has = (n) => names.has(`${n}.${TRIVY_GROUP}`);
    const installed = [...names].some((n) => n?.endsWith(`.${TRIVY_GROUP}`));
    res.json({
      installed,
      reports: {
        vulnerability: has('vulnerabilityreports'),
        configAudit: has('configauditreports'),
        rbac: has('rbacassessmentreports') || has('clusterrbacassessmentreports'),
        exposedSecret: has('exposedsecretreports'),
      },
      // When the official operator is absent, look for a *different* Trivy
      // operator (e.g. devopstales/trivy-operator, group trivy-operator.
      // devopstales.io) so the UI can explain the mismatch instead of just
      // saying "not installed" when the user clearly did install one.
      foreignOperator: installed ? null : detectForeignTrivy(names, TRIVY_GROUP),
    });
  } catch (e) {
    res.json({ installed: false, error: firstLine(e.message) });
  }
});

// Image vulnerability reports → grouped by image, with severity + CVE detail.
app.get('/api/security/vulnerabilities', async (req, res) => {
  try {
    const items = await listTrivy('vulnerabilityreports');
    if (items === null) return res.json({ installed: false, images: [], summary: emptySummary() });
    const ns = req.query.namespace && req.query.namespace !== 'all' ? req.query.namespace : null;
    const total = emptySummary();
    const byImage = new Map();
    for (const r of items) {
      const owner = trivyOwner(r);
      if (ns && owner.namespace !== ns) continue;
      const rep = r.report || {};
      const art = rep.artifact || {};
      const reg = rep.registry?.server || '';
      const image = `${reg ? reg + '/' : ''}${art.repository || '?'}${art.tag ? ':' + art.tag : (art.digest ? '@' + String(art.digest).slice(0, 19) : '')}`;
      addSummary(total, rep.summary);
      const scannedAt = rep.updateTimestamp || r.metadata?.creationTimestamp || '';
      if (!byImage.has(image)) byImage.set(image, {
        image, repository: art.repository || '', tag: art.tag || '',
        digest: art.digest || '', registry: reg,
        os: `${rep.os?.family || ''} ${rep.os?.name || ''}`.trim(),
        namespace: owner.namespace, status: 'Scanned',
        scanner: [rep.scanner?.name, rep.scanner?.version].filter(Boolean).join(' '),
        scannedAt, summary: emptySummary(), workloads: [], vulnerabilities: [], secrets: 0, _seen: new Set(),
      });
      const g = byImage.get(image);
      if (scannedAt > g.scannedAt) g.scannedAt = scannedAt;
      addSummary(g.summary, rep.summary);
      g.workloads.push({ kind: owner.kind, name: owner.name, namespace: owner.namespace, container: owner.container });
      for (const v of (rep.vulnerabilities || [])) {
        const key = v.vulnerabilityID + '|' + v.resource + '|' + v.installedVersion;
        if (g._seen.has(key)) continue; g._seen.add(key);
        g.vulnerabilities.push({
          id: v.vulnerabilityID, severity: sev(v.severity), pkg: v.resource || '',
          installedVersion: v.installedVersion || '', fixedVersion: v.fixedVersion || '',
          title: v.title || '', link: v.primaryLink || (v.links || [])[0] || '', score: v.score,
        });
      }
    }
    // Merge exposed-secret counts (a separate Trivy Operator report) by image.
    const secretItems = await listTrivy('exposedsecretreports');
    for (const r of (secretItems || [])) {
      const owner = trivyOwner(r);
      if (ns && owner.namespace !== ns) continue;
      const rep = r.report || {};
      const art = rep.artifact || {};
      const reg = rep.registry?.server || '';
      const image = `${reg ? reg + '/' : ''}${art.repository || '?'}${art.tag ? ':' + art.tag : (art.digest ? '@' + String(art.digest).slice(0, 19) : '')}`;
      const g = byImage.get(image);
      if (g) g.secrets = (g.secrets || 0) + (rep.summary ? sevTotalOf({ CRITICAL: rep.summary.criticalCount, HIGH: rep.summary.highCount, MEDIUM: rep.summary.mediumCount, LOW: rep.summary.lowCount }) : (rep.secrets || []).length);
    }

    const order = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3, UNKNOWN: 4 };
    const images = [...byImage.values()].map((g) => {
      delete g._seen;
      g.platform = g.platform || g.os;
      g.criticalCount = g.summary.CRITICAL;
      g.vulnerabilities.sort((a, b) => order[a.severity] - order[b.severity] || (b.score || 0) - (a.score || 0));
      return g;
    }).sort((a, b) => (b.summary.CRITICAL - a.summary.CRITICAL) || (b.summary.HIGH - a.summary.HIGH));
    // Results donut: images with any finding vs clean.
    const vulnerable = images.filter((g) => sevTotalOf(g.summary) > 0).length;
    const results = { vulnerable, ok: images.length - vulnerable };
    // Status donut: scanned vs not-scanned (best-effort pod count for the total).
    const scanned = images.length;
    let podCount = null;
    try {
      const pods = await kubeConfig.makeApiClient(k8s.CoreV1Api).listPodForAllNamespaces({ limit: 5000 });
      podCount = (pods.items || []).length;
    } catch { /* best-effort */ }
    res.json({
      installed: true, images, summary: total, reportCount: items.length,
      results, scanned, notScanned: podCount != null ? Math.max(0, podCount - scanned) : null,
    });
  } catch (e) {
    res.status(500).json({ error: firstLine(e.message) });
  }
});

// Config-audit (resource best-practice) + RBAC assessment reports. `kind` picks
// which: 'config' (configauditreports) or 'rbac' (rbac + cluster rbac).
app.get('/api/security/checks', async (req, res) => {
  try {
    const which = req.query.kind === 'rbac' ? 'rbac' : 'config';
    let items;
    if (which === 'config') {
      items = await listTrivy('configauditreports');
      if (items === null) return res.json({ installed: false, resources: [], summary: emptySummary() });
    } else {
      const nsR = await listTrivy('rbacassessmentreports');
      const clR = await listTrivy('clusterrbacassessmentreports', { cluster: true });
      if (nsR === null && clR === null) return res.json({ installed: false, resources: [], summary: emptySummary() });
      items = [...(nsR || []), ...(clR || [])];
    }
    const ns = req.query.namespace && req.query.namespace !== 'all' ? req.query.namespace : null;
    const total = emptySummary();
    const order = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3, UNKNOWN: 4 };
    const resources = [];
    for (const r of items) {
      const owner = trivyOwner(r);
      if (ns && owner.namespace && owner.namespace !== ns) continue;
      const rep = r.report || {};
      addSummary(total, rep.summary);
      const failed = (rep.checks || []).filter((c) => c.success === false).map((c) => ({
        id: c.checkID || c.id || '', title: c.title || '', severity: sev(c.severity),
        category: c.category || '', message: (c.messages || [])[0] || c.description || '', remediation: c.remediation || '',
      })).sort((a, b) => order[a.severity] - order[b.severity]);
      if (!failed.length) continue;
      resources.push({
        kind: owner.kind || 'Cluster', name: owner.name, namespace: owner.namespace,
        createdAt: r.metadata?.creationTimestamp || '',
        scannedAt: rep.updateTimestamp || r.metadata?.creationTimestamp || '',
        scanner: [rep.scanner?.name, rep.scanner?.version].filter(Boolean).join(' '),
        labels: Object.keys(r.metadata?.labels || {}).length,
        summary: rep.summary && {
          CRITICAL: rep.summary.criticalCount || 0, HIGH: rep.summary.highCount || 0, MEDIUM: rep.summary.mediumCount || 0, LOW: rep.summary.lowCount || 0, UNKNOWN: 0,
        } || emptySummary(),
        checks: failed,
      });
    }
    resources.sort((a, b) => (b.summary.CRITICAL - a.summary.CRITICAL) || (b.summary.HIGH - a.summary.HIGH));
    res.json({ installed: true, resources, summary: total, reportCount: items.length });
  } catch (e) {
    res.status(500).json({ error: firstLine(e.message) });
  }
});

// ---- Built-in image scanning (bundled Trivy, no in-cluster operator) ----
const scanResultShape = () => {
  const s = trivyScan.scanState;
  return {
    running: s.running, done: s.done, phase: s.phase, total: s.total, scanned: s.scanned,
    startedAt: s.startedAt, finishedAt: s.finishedAt, error: s.error,
    installed: !!s.images, images: s.images || [], summary: s.summary,
    results: s.results, scanned: s.scanned,
    notScanned: s.total ? Math.max(0, s.total - s.scanned) : null,
    source: 'trivy-builtin',
  };
};

app.get('/api/security/scan/status', async (req, res) => {
  const t = await trivyScan.trivyAvailable();
  const s = trivyScan.scanState;
  const hasResult = (s.context === currentContext && !!s.images) || !!trivyScan.loadScan(currentContext);
  res.json({ ...t, running: s.running, done: s.done, hasResult });
});

app.post('/api/security/scan', async (req, res) => {
  if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
  const t = await trivyScan.trivyAvailable();
  if (!t.available && !t.installable) return res.status(400).json({ error: 'trivy is not available and cannot be auto-installed on this platform.' });
  if (trivyScan.scanState.running) return res.json({ started: false, ...scanResultShape() });
  try {
    const pods = await kubeConfig.makeApiClient(k8s.CoreV1Api).listPodForAllNamespaces({ limit: 5000 });
    const byImage = trivyScan.listClusterImages(pods.items || [], req.body?.namespace);
    await trivyScan.startScan(byImage, currentContext);
    res.json({ started: true, ...scanResultShape() });
  } catch (e) {
    res.status(500).json({ error: firstLine(e.message) });
  }
});

app.get('/api/security/scan', (req, res) => {
  const s = trivyScan.scanState;
  // Live/in-memory scan for the current context wins; otherwise fall back to the
  // persisted result for this cluster (survives an app restart / context switch).
  if (s.context === currentContext && (s.images || s.running)) return res.json(scanResultShape());
  const cached = trivyScan.loadScan(currentContext);
  if (cached && cached.images?.length) {
    return res.json({
      installed: true, running: false, done: true, phase: 'done', cached: true, source: 'trivy-builtin',
      images: cached.images, summary: cached.summary, results: cached.results,
      scanned: cached.scanned, total: cached.total, notScanned: null, finishedAt: cached.finishedAt,
    });
  }
  res.json(scanResultShape());
});

// Applications that aren't fully Synced+Healthy — the "Needs attention" panel.
const needsAttention = (a) => a.syncStatus !== 'Synced' || (a.healthStatus !== 'Healthy' && a.healthStatus !== 'Unknown');

// Is ArgoCD installed on the current cluster? (cached briefly)
app.get('/api/argocd/status', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const cacheKey = getCacheKey('argocd-status', { ctx: currentContext });
    const cached = getCache(cacheKey);
    if (cached) { res.set('X-Cache', 'HIT'); return res.json(cached); }
    let installed = false;
    try {
      const { stdout } = await execFileAsync('kubectl', kctl('get', 'crd', 'applications.argoproj.io', '-o', 'name'),
        { encoding: 'utf-8', timeout: 12000 });
      installed = stdout.trim().length > 0;
    } catch { installed = false; }
    // Best-effort: the external Argo CD UI URL (from the argocd-cm configmap).
    let url = '';
    if (installed) {
      try {
        const { stdout } = await execFileAsync('kubectl', kctl('get', 'configmap', 'argocd-cm', '-n', 'argocd', '-o', 'jsonpath={.data.url}'),
          { encoding: 'utf-8', timeout: 8000 });
        url = (stdout || '').trim();
      } catch { /* no argocd-cm / different namespace — button just hidden */ }
    }
    const result = { installed, url };
    setCache(cacheKey, result, CACHE_TTL.namespaces);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// List all ArgoCD Applications (parsed summary)
app.get('/api/argocd/applications', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const cacheKey = getCacheKey('argocd-apps', { ctx: currentContext });
    const cached = getCache(cacheKey);
    if (cached) { res.set('X-Cache', 'HIT'); return res.json(cached); }
    const { stdout } = await execFileAsync('kubectl', kctl('get', 'applications.argoproj.io', '-A', '-o', 'json'),
      { encoding: 'utf-8', maxBuffer: 100 * 1024 * 1024, timeout: 25000 });
    const items = (JSON.parse(stdout).items || []).map(parseArgoApp);
    items.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    const result = { applications: items };
    setCache(cacheKey, result, CACHE_TTL.resources);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: (error.stderr || error.message || 'Failed to list applications').trim(), applications: [] });
  }
});

// Best-effort health for a live child resource (Argo CD computes these too).
function liveChildHealth(kind, item) {
  if (kind === 'Pod') {
    const phase = item.status?.phase;
    if (phase === 'Succeeded') return { status: 'Healthy' };
    if (phase === 'Failed') return { status: 'Degraded', message: item.status?.reason || '' };
    const cs = item.status?.containerStatuses || [];
    const bad = cs.map(c => c.state?.waiting?.reason).find(r => /CrashLoopBackOff|Error|ImagePullBackOff|ErrImagePull|CreateContainerError|RunContainerError/.test(r || ''));
    if (bad) return { status: 'Degraded', message: bad };
    const ready = (item.status?.conditions || []).find(c => c.type === 'Ready')?.status === 'True';
    if (phase === 'Running' && ready) return { status: 'Healthy' };
    return { status: 'Progressing' };
  }
  if (kind === 'ReplicaSet') {
    const desired = item.spec?.replicas || 0, ready = item.status?.readyReplicas || 0;
    return { status: ready >= desired ? 'Healthy' : 'Progressing' };
  }
  if (kind === 'Job') {
    if (item.status?.succeeded) return { status: 'Healthy' };
    if (item.status?.failed) return { status: 'Degraded' };
    return { status: 'Progressing' };
  }
  return { status: 'Healthy' };
}

// One Application in full (summary + managed resources + conditions + last op)
app.get('/api/argocd/application/:namespace/:name', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const { namespace, name } = req.params;
    const { stdout } = await execFileAsync('kubectl',
      kctl('get', 'applications.argoproj.io', name, '-n', namespace, '-o', 'json'),
      { encoding: 'utf-8', maxBuffer: 40 * 1024 * 1024, timeout: 15000 });
    const a = JSON.parse(stdout);
    const spec = a.spec || {}, st = a.status || {};
    const keyOf = (kind, ns, nm) => `${kind}|${ns || ''}|${nm}`;
    const resources = (st.resources || []).map(r => ({
      group: r.group || '', version: r.version || '', kind: r.kind,
      namespace: r.namespace || '', name: r.name,
      syncStatus: r.status || 'Unknown',
      healthStatus: r.health?.status || '',
      healthMessage: r.health?.message || '',
      parentKey: null, managed: true, createdAt: '',
    }));

    // ---- augment with live descendants (Deployment→RS→Pod, Service→EndpointSlice,
    // CronJob→Job→Pod) by walking ownerReferences, so the tree matches Argo CD ----
    try {
      const nsSet = new Set(resources.map(r => r.namespace).filter(Boolean));
      if (spec.destination?.namespace) nsSet.add(spec.destination.namespace);
      const namespaces = [...nsSet].slice(0, 12);
      const kindMap = { pods: 'Pod', replicasets: 'ReplicaSet', endpointslices: 'EndpointSlice', jobs: 'Job' };
      const live = [];
      await Promise.all(namespaces.flatMap(ns => Object.keys(kindMap).map(async plural => {
        try {
          const { stdout: out } = await execFileAsync('kubectl',
            kctl('get', plural, '-n', ns, '-o', 'json'),
            { encoding: 'utf-8', maxBuffer: 80 * 1024 * 1024, timeout: 15000 });
          for (const it of (JSON.parse(out).items || [])) live.push({ item: it, kind: kindMap[plural], ns });
        } catch { /* best-effort per kind/namespace (RBAC etc.) */ }
      })));

      const nodeByKey = new Map();
      resources.forEach(r => nodeByKey.set(keyOf(r.kind, r.namespace, r.name), r));
      const remaining = live.slice();
      let added = true, pass = 0;
      while (added && pass < 5) {
        added = false; pass++;
        for (let i = remaining.length - 1; i >= 0; i--) {
          const { item, kind, ns } = remaining[i];
          const nm = item.metadata?.name;
          if (!nm) { remaining.splice(i, 1); continue; }
          const key = keyOf(kind, ns, nm);
          if (nodeByKey.has(key)) { remaining.splice(i, 1); continue; }
          if (kind === 'ReplicaSet' && !(item.spec?.replicas || item.status?.replicas)) { remaining.splice(i, 1); continue; } // drop scaled-down history
          let parentKey = null;
          for (const o of (item.metadata?.ownerReferences || [])) {
            const k = keyOf(o.kind, ns, o.name);
            if (nodeByKey.has(k)) { parentKey = k; break; }
          }
          if (!parentKey && kind === 'EndpointSlice') {
            const svc = item.metadata?.labels?.['kubernetes.io/service-name'];
            if (svc && nodeByKey.has(keyOf('Service', ns, svc))) parentKey = keyOf('Service', ns, svc);
          }
          if (!parentKey) continue;
          const h = liveChildHealth(kind, item);
          const node = {
            group: (item.apiVersion || '').includes('/') ? item.apiVersion.split('/')[0] : '',
            version: '', kind, namespace: ns, name: nm,
            syncStatus: '', healthStatus: h.status, healthMessage: h.message || '',
            parentKey, managed: false, createdAt: item.metadata?.creationTimestamp || '',
          };
          nodeByKey.set(key, node); resources.push(node); remaining.splice(i, 1); added = true;
        }
      }
    } catch { /* live-tree augmentation is best-effort */ }
    // events on the Application object (sync started/completed, health changes, …)
    let events = [];
    try {
      const { stdout: ev } = await execFileAsync('kubectl',
        kctl('get', 'events', '-n', namespace, '--field-selector', `involvedObject.name=${name},involvedObject.kind=Application`, '-o', 'json'),
        { encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024, timeout: 10000 });
      events = (JSON.parse(ev).items || [])
        .map(e => ({ type: e.type, reason: e.reason, message: e.message, count: e.count, lastTimestamp: e.lastTimestamp || e.eventTime }))
        .sort((x, y) => new Date(y.lastTimestamp) - new Date(x.lastTimestamp))
        .slice(0, 20);
    } catch { /* events are best-effort */ }
    res.json({
      app: parseArgoApp(a),
      sources: spec.sources || (spec.source ? [spec.source] : []),
      destination: spec.destination || {},
      syncPolicy: spec.syncPolicy || {},
      resources,
      conditions: st.conditions || [],
      operationState: st.operationState
        ? { phase: st.operationState.phase, message: st.operationState.message, startedAt: st.operationState.startedAt, finishedAt: st.operationState.finishedAt, revision: (st.operationState.syncResult?.revision || '').slice(0, 7) }
        : null,
      history: (st.history || []).map(h => ({ id: h.id, revision: h.revision, deployedAt: h.deployedAt })).reverse(),
      events,
    });
  } catch (error) {
    res.status(500).json({ error: (error.stderr || error.message || 'Failed to get application').trim() });
  }
});

// Trigger a sync of an Application. Body accepts options:
// { prune, dryRun, applyOnly, force, replace, revision }
app.post('/api/argocd/application/:namespace/:name/sync', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const { namespace, name } = req.params;
    const o = req.body || {};
    const sync = {};
    if (o.prune) sync.prune = true;
    if (o.dryRun) sync.dryRun = true;
    if (o.revision) sync.revision = String(o.revision);
    const syncOptions = [];
    if (o.applyOnly) syncOptions.push('ApplyOutOfSyncOnly=true');
    if (o.replace) syncOptions.push('Replace=true');
    if (o.force) syncOptions.push('Force=true');
    if (syncOptions.length) sync.syncOptions = syncOptions;
    const patch = JSON.stringify({ operation: { initiatedBy: { username: 'k8sight' }, sync } });
    const out = await runKubectl(['patch', 'applications.argoproj.io', name, '-n', namespace, '--type', 'merge', '-p', patch]);
    cache.clear();
    res.json({ success: true, message: out || 'Sync triggered' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete an Application. ?cascade=false removes the argocd finalizer first so
// the managed resources are left in place (orphan); default cascades.
app.delete('/api/argocd/application/:namespace/:name', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const { namespace, name } = req.params;
    const cascade = req.query.cascade !== 'false';
    if (!cascade) {
      // drop the finalizer so deletion doesn't cascade to the managed resources
      await runKubectl(['patch', 'applications.argoproj.io', name, '-n', namespace, '--type', 'merge', '-p', JSON.stringify({ metadata: { finalizers: null } })]);
    }
    const out = await runKubectl(['delete', 'applications.argoproj.io', name, '-n', namespace]);
    cache.clear();
    res.json({ success: true, message: out || `${name} deleted` });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// List AppProjects
app.get('/api/argocd/projects', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const cacheKey = getCacheKey('argocd-projects', { ctx: currentContext });
    const cached = getCache(cacheKey);
    if (cached) { res.set('X-Cache', 'HIT'); return res.json(cached); }
    const { stdout } = await execFileAsync('kubectl', kctl('get', 'appprojects.argoproj.io', '-A', '-o', 'json'),
      { encoding: 'utf-8', maxBuffer: 40 * 1024 * 1024, timeout: 20000 });
    const projects = (JSON.parse(stdout).items || []).map(p => {
      const s = p.spec || {};
      return {
        name: p.metadata?.name, namespace: p.metadata?.namespace,
        description: s.description || '',
        sourceRepos: s.sourceRepos || [],
        destinations: (s.destinations || []).map(d => `${d.server || d.name || '*'}/${d.namespace || '*'}`),
        clusterResourceWhitelist: (s.clusterResourceWhitelist || []).length,
        roles: (s.roles || []).map(r => r.name),
        createdAt: p.metadata?.creationTimestamp,
      };
    }).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    const result = { projects };
    setCache(cacheKey, result, CACHE_TTL.resources);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: (error.stderr || error.message || 'Failed to list projects').trim(), projects: [] });
  }
});

// List ApplicationSets (may be absent — controller not installed)
app.get('/api/argocd/applicationsets', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const cacheKey = getCacheKey('argocd-appsets', { ctx: currentContext });
    const cached = getCache(cacheKey);
    if (cached) { res.set('X-Cache', 'HIT'); return res.json(cached); }
    let available = true, appSets = [];
    try {
      const { stdout } = await execFileAsync('kubectl', kctl('get', 'applicationsets.argoproj.io', '-A', '-o', 'json'),
        { encoding: 'utf-8', maxBuffer: 40 * 1024 * 1024, timeout: 20000 });
      appSets = (JSON.parse(stdout).items || []).map(as => {
        const s = as.spec || {}, st = as.status || {};
        return {
          name: as.metadata?.name, namespace: as.metadata?.namespace,
          generators: (s.generators || []).map(g => Object.keys(g)[0]).filter(Boolean),
          destinationNamespace: s.template?.spec?.destination?.namespace || '',
          project: s.template?.spec?.project || '',
          conditions: (st.conditions || []).map(c => ({ type: c.type, status: c.status, message: c.message })),
          createdAt: as.metadata?.creationTimestamp,
        };
      }).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    } catch (e) {
      if (/NotFound|doesn't have a resource type|the server doesn't have/i.test(e.stderr || e.message || '')) available = false;
      else throw e;
    }
    const result = { available, applicationSets: appSets };
    setCache(cacheKey, result, CACHE_TTL.resources);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: (error.stderr || error.message || 'Failed to list application sets').trim(), applicationSets: [] });
  }
});

const b64 = (v) => { try { return Buffer.from(v || '', 'base64').toString('utf-8'); } catch { return ''; } };

// Repositories ArgoCD is wired to. Repos may be stored as secrets, or configured
// inline in Applications — so we merge repo secrets with the distinct repoURLs
// actually referenced by Applications.
app.get('/api/argocd/repositories', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const cacheKey = getCacheKey('argocd-repos', { ctx: currentContext });
    const cached = getCache(cacheKey);
    if (cached) { res.set('X-Cache', 'HIT'); return res.json(cached); }
    const byUrl = new Map();
    try {
      const { stdout } = await execFileAsync('kubectl', kctl('get', 'secrets', '-A', '-l', 'argocd.argoproj.io/secret-type=repository', '-o', 'json'),
        { encoding: 'utf-8', maxBuffer: 40 * 1024 * 1024, timeout: 15000 });
      for (const s of JSON.parse(stdout).items || []) {
        const d = s.data || {};
        const url = b64(d.url);
        if (url) byUrl.set(url, { url, name: b64(d.name), type: b64(d.type) || 'git', project: b64(d.project) || '', source: 'secret' });
      }
    } catch { /* fall through to app-derived */ }
    // derive from applications
    try {
      const { stdout } = await execFileAsync('kubectl', kctl('get', 'applications.argoproj.io', '-A', '-o', 'json'),
        { encoding: 'utf-8', maxBuffer: 100 * 1024 * 1024, timeout: 25000 });
      for (const a of JSON.parse(stdout).items || []) {
        const spec = a.spec || {};
        const srcs = spec.sources || (spec.source ? [spec.source] : []);
        for (const s of srcs) {
          const url = s.repoURL;
          if (!url) continue;
          if (!byUrl.has(url)) byUrl.set(url, { url, name: '', type: s.chart ? 'helm' : 'git', project: '', source: 'application', appCount: 0 });
          const r = byUrl.get(url); r.appCount = (r.appCount || 0) + 1;
        }
      }
    } catch { /* best-effort */ }
    const repositories = [...byUrl.values()].sort((a, b) => (a.url || '').localeCompare(b.url || ''));
    const result = { repositories };
    setCache(cacheKey, result, CACHE_TTL.resources);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: (error.stderr || error.message || 'Failed to list repositories').trim(), repositories: [] });
  }
});

// Clusters ArgoCD manages (stored as secrets; plus the implicit in-cluster).
app.get('/api/argocd/clusters', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const cacheKey = getCacheKey('argocd-clusters', { ctx: currentContext });
    const cached = getCache(cacheKey);
    if (cached) { res.set('X-Cache', 'HIT'); return res.json(cached); }
    const clusters = [];
    try {
      const { stdout } = await execFileAsync('kubectl', kctl('get', 'secrets', '-A', '-l', 'argocd.argoproj.io/secret-type=cluster', '-o', 'json'),
        { encoding: 'utf-8', maxBuffer: 40 * 1024 * 1024, timeout: 15000 });
      for (const s of JSON.parse(stdout).items || []) {
        const d = s.data || {};
        clusters.push({ name: b64(d.name), server: b64(d.server) });
      }
    } catch { /* best-effort */ }
    clusters.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    const result = { clusters };
    setCache(cacheKey, result, CACHE_TTL.resources);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: (error.stderr || error.message || 'Failed to list clusters').trim(), clusters: [] });
  }
});

// Refresh an Application (re-compares against git without syncing)
app.post('/api/argocd/application/:namespace/:name/refresh', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const { namespace, name } = req.params;
    const hard = req.body?.hard ? 'hard' : 'normal';
    const out = await runKubectl(['annotate', 'applications.argoproj.io', name, '-n', namespace,
      `argocd.argoproj.io/refresh=${hard}`, '--overwrite']);
    cache.clear();
    res.json({ success: true, message: out || 'Refresh requested' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==================================================================
// Flux CD — GitOps Toolkit. Auto-detected from the Flux CRDs
// (*.toolkit.fluxcd.io) and read straight from the cluster via kubectl, exactly
// like the Argo CD integration above: a dashboard overview, per-kind list +
// detail, reconcile / suspend / resume actions, and events for the activity
// timeline.
// ==================================================================
const FLUX_GROUPS = {
  source: 'source.toolkit.fluxcd.io',
  kustomize: 'kustomize.toolkit.fluxcd.io',
  helm: 'helm.toolkit.fluxcd.io',
  notification: 'notification.toolkit.fluxcd.io',
  image: 'image.toolkit.fluxcd.io',
};
// kind-key -> { kind, resource (fully-qualified kubectl name), category, suspendable }
const FLUX_KINDS = {
  kustomization:         { kind: 'Kustomization',         resource: `kustomizations.${FLUX_GROUPS.kustomize}`,         category: 'kustomizations', suspendable: true },
  helmrelease:           { kind: 'HelmRelease',           resource: `helmreleases.${FLUX_GROUPS.helm}`,                category: 'helmreleases', suspendable: true },
  gitrepository:         { kind: 'GitRepository',         resource: `gitrepositories.${FLUX_GROUPS.source}`,           category: 'sources', suspendable: true },
  ocirepository:         { kind: 'OCIRepository',         resource: `ocirepositories.${FLUX_GROUPS.source}`,           category: 'sources', suspendable: true },
  helmrepository:        { kind: 'HelmRepository',        resource: `helmrepositories.${FLUX_GROUPS.source}`,          category: 'sources', suspendable: true },
  bucket:                { kind: 'Bucket',                resource: `buckets.${FLUX_GROUPS.source}`,                   category: 'sources', suspendable: true },
  helmchart:             { kind: 'HelmChart',             resource: `helmcharts.${FLUX_GROUPS.source}`,                category: 'sources', suspendable: true },
  externalartifact:      { kind: 'ExternalArtifact',      resource: `externalartifacts.${FLUX_GROUPS.source}`,         category: 'sources', suspendable: false },
  alert:                 { kind: 'Alert',                 resource: `alerts.${FLUX_GROUPS.notification}`,              category: 'notifications', suspendable: true },
  provider:              { kind: 'Provider',              resource: `providers.${FLUX_GROUPS.notification}`,           category: 'notifications', suspendable: false },
  receiver:              { kind: 'Receiver',              resource: `receivers.${FLUX_GROUPS.notification}`,           category: 'notifications', suspendable: true },
  imagerepository:       { kind: 'ImageRepository',       resource: `imagerepositories.${FLUX_GROUPS.image}`,          category: 'image', suspendable: true },
  imagepolicy:           { kind: 'ImagePolicy',           resource: `imagepolicies.${FLUX_GROUPS.image}`,              category: 'image', suspendable: false },
  imageupdateautomation: { kind: 'ImageUpdateAutomation', resource: `imageupdateautomations.${FLUX_GROUPS.image}`,     category: 'image', suspendable: true },
};

// Reconciliation state from status.conditions + spec.suspend.
const fluxState = (item) => {
  if (item.spec?.suspend === true) return 'Suspended';
  const conds = item.status?.conditions || [];
  const ready = conds.find((c) => c.type === 'Ready');
  const reconciling = conds.find((c) => c.type === 'Reconciling');
  const stalled = conds.find((c) => c.type === 'Stalled');
  if (stalled?.status === 'True') return 'Failed';
  if (ready?.status === 'True') return 'Ready';
  if (ready?.status === 'False') return /progress|inprogress|reconcil/i.test(ready.reason || '') ? 'Reconciling' : 'Failed';
  if (reconciling?.status === 'True') return 'Reconciling';
  return conds.length ? 'Reconciling' : 'Unknown';
};
const fluxSourceRef = (item, kindKey) => {
  const s = item.spec || {};
  const ref = s.sourceRef || s.chart?.spec?.sourceRef;
  if ((kindKey === 'kustomization' || kindKey === 'helmrelease') && ref) {
    return { kind: ref.kind, name: ref.name, namespace: ref.namespace || item.metadata?.namespace };
  }
  return null;
};
const fluxRevision = (item) => {
  const st = item.status || {};
  return String(st.artifact?.revision || st.lastAppliedRevision || st.lastAttemptedRevision || '');
};
const parseFlux = (item, kindKey) => {
  const meta = item.metadata || {}, spec = item.spec || {}, st = item.status || {};
  const ready = (st.conditions || []).find((c) => c.type === 'Ready');
  return {
    kindKey,
    kind: FLUX_KINDS[kindKey]?.kind || item.kind,
    category: FLUX_KINDS[kindKey]?.category,
    name: meta.name,
    namespace: meta.namespace,
    state: fluxState(item),
    suspended: spec.suspend === true,
    suspendable: !!FLUX_KINDS[kindKey]?.suspendable,
    message: ready?.message || '',
    reason: ready?.reason || '',
    revision: fluxRevision(item),
    source: fluxSourceRef(item, kindKey),
    lastReconciled: ready?.lastTransitionTime || st.lastHandledReconcileAt || '',
    createdAt: meta.creationTimestamp,
    interval: spec.interval || '',
    // kind-specific extras surfaced in list/detail
    url: spec.url || '',
    type: spec.type || '',
    chart: spec.chart?.spec?.chart || (typeof spec.chart === 'string' ? spec.chart : '') || '',
    chartVersion: st.history?.[0]?.chartVersion || spec.chart?.spec?.version || '',
    path: spec.path || '',
    prune: spec.prune === true,
    targetNamespace: spec.targetNamespace || spec.chart?.spec?.targetNamespace || '',
    lastAppliedRevision: st.lastAppliedRevision || st.lastAttemptedRevision || '',
  };
};

// Detect which Flux CRD groups are installed.
app.get('/api/flux/status', async (req, res) => {
  try {
    if (!kubeConfig) return res.json({ installed: false, groups: {} });
    const cacheKey = getCacheKey('flux-status', { ctx: currentContext });
    const cached = getCache(cacheKey);
    if (cached) { res.set('X-Cache', 'HIT'); return res.json(cached); }
    let groups = { kinds: {} };
    try {
      const api = kubeConfig.makeApiClient(k8s.ApiextensionsV1Api);
      const { items } = await api.listCustomResourceDefinition();
      const names = new Set(items.map((c) => c.metadata?.name));
      const kinds = {};
      for (const [key, def] of Object.entries(FLUX_KINDS)) kinds[key] = names.has(def.resource);
      groups = {
        source: names.has(`gitrepositories.${FLUX_GROUPS.source}`),
        kustomize: names.has(`kustomizations.${FLUX_GROUPS.kustomize}`),
        helm: names.has(`helmreleases.${FLUX_GROUPS.helm}`),
        notification: names.has(`alerts.${FLUX_GROUPS.notification}`),
        image: names.has(`imagerepositories.${FLUX_GROUPS.image}`),
        kinds,
      };
    } catch { groups = { kinds: {} }; }
    const installed = !!(groups.source || groups.kustomize || groups.helm || groups.notification || groups.image);
    const result = { installed, groups };
    setCache(cacheKey, result, CACHE_TTL.namespaces);
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message, installed: false }); }
});

// List one Flux kind (returns [] for a missing CRD rather than erroring).
const listFluxKind = async (kindKey, { namespace } = {}) => {
  const def = FLUX_KINDS[kindKey];
  if (!def) return [];
  const nsArgs = namespace && namespace !== 'all' ? ['-n', namespace] : ['-A'];
  try {
    const { stdout } = await execFileAsync('kubectl', kctl('get', def.resource, ...nsArgs, '-o', 'json'),
      { encoding: 'utf-8', maxBuffer: 80 * 1024 * 1024, timeout: 20000 });
    return (JSON.parse(stdout).items || []).map((i) => parseFlux(i, kindKey));
  } catch (e) {
    if (/NotFound|doesn't have a resource type|could not find|the server could not find/i.test(e.stderr || e.message || '')) return [];
    throw e;
  }
};

app.get('/api/flux/resources', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const kindKey = String(req.query.kind || '');
    if (!FLUX_KINDS[kindKey]) return res.status(400).json({ error: 'Unknown Flux kind' });
    const cacheKey = getCacheKey('flux-res', { ctx: currentContext, kindKey });
    const cached = getCache(cacheKey);
    if (cached) { res.set('X-Cache', 'HIT'); return res.json(cached); }
    const items = await listFluxKind(kindKey);
    items.sort((a, b) => `${a.namespace}/${a.name}`.localeCompare(`${b.namespace}/${b.name}`));
    const result = { kind: FLUX_KINDS[kindKey].kind, kindKey, resources: items };
    setCache(cacheKey, result, CACHE_TTL.resources);
    res.json(result);
  } catch (e) { res.status(500).json({ error: (e.stderr || e.message || '').trim(), resources: [] }); }
});

// Dashboard overview: per-category ready/total, needs-attention, recent activity.
app.get('/api/flux/overview', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const cacheKey = getCacheKey('flux-overview', { ctx: currentContext });
    const cached = getCache(cacheKey);
    if (cached) { res.set('X-Cache', 'HIT'); return res.json(cached); }
    const keys = Object.keys(FLUX_KINDS);
    const lists = await Promise.all(keys.map((k) => listFluxKind(k).catch(() => [])));
    const all = [];
    keys.forEach((k, i) => lists[i].forEach((r) => all.push(r)));
    const summary = {};
    for (const r of all) {
      const c = r.category;
      const s = (summary[c] = summary[c] || { total: 0, ready: 0, reconciling: 0, failed: 0, suspended: 0 });
      s.total++;
      if (r.state === 'Ready') s.ready++;
      else if (r.state === 'Reconciling') s.reconciling++;
      else if (r.state === 'Failed') s.failed++;
      else if (r.state === 'Suspended') s.suspended++;
    }
    // "Needs attention" = anything not Ready (reconciling, failed, suspended), as in Lens.
    const attention = all.filter((r) => r.state !== 'Ready')
      .sort((a, b) => (a.state === 'Failed' ? -1 : 1) - (b.state === 'Failed' ? -1 : 1));
    const total = all.length;
    const ready = all.filter((r) => r.state === 'Ready').length;
    const healthy = !all.some((r) => r.state === 'Failed');
    let activity = [];
    try {
      const { stdout } = await execFileAsync('kubectl', kctl('get', 'events', '-A', '-o', 'json'),
        { encoding: 'utf-8', maxBuffer: 80 * 1024 * 1024, timeout: 20000 });
      const fluxKindNames = new Set(Object.values(FLUX_KINDS).map((d) => d.kind));
      activity = (JSON.parse(stdout).items || [])
        .filter((e) => fluxKindNames.has(e.involvedObject?.kind))
        .map((e) => ({
          kind: e.involvedObject.kind, name: e.involvedObject.name, namespace: e.involvedObject.namespace,
          type: e.type, reason: e.reason, message: e.message, count: e.count || e.series?.count || 1,
          at: e.lastTimestamp || e.series?.lastObservedTime || e.eventTime || e.metadata?.creationTimestamp,
        }))
        .sort((a, b) => new Date(b.at) - new Date(a.at))
        .slice(0, 60);
    } catch { /* events are best-effort */ }
    const result = { total, ready, healthy, summary, attention, activity };
    setCache(cacheKey, result, CACHE_TTL.resources);
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// One Flux resource in full (properties + reconciliation + conditions + events).
app.get('/api/flux/resource/:kindKey/:namespace/:name', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const { kindKey, namespace, name } = req.params;
    const def = FLUX_KINDS[kindKey];
    if (!def) return res.status(400).json({ error: 'Unknown Flux kind' });
    const { stdout } = await execFileAsync('kubectl', kctl('get', def.resource, name, '-n', namespace, '-o', 'json'),
      { encoding: 'utf-8', maxBuffer: 40 * 1024 * 1024, timeout: 15000 });
    const item = JSON.parse(stdout);
    let events = [];
    try {
      const { stdout: ev } = await execFileAsync('kubectl', kctl('get', 'events', '-n', namespace,
        '--field-selector', `involvedObject.name=${name},involvedObject.kind=${def.kind}`, '-o', 'json'),
        { encoding: 'utf-8', maxBuffer: 20 * 1024 * 1024, timeout: 12000 });
      events = (JSON.parse(ev).items || [])
        .map((e) => ({ type: e.type, reason: e.reason, message: e.message, count: e.count || 1, at: e.lastTimestamp || e.eventTime }))
        .sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 30);
    } catch { /* events optional */ }
    // Managed resources — the inventory a Kustomization / HelmRelease applies.
    // Kustomization: status.inventory.entries[].id = "ns_name_group_kind".
    // HelmRelease:   status.history[0].* has no inventory; left empty.
    const managed = (item.status?.inventory?.entries || []).map((e) => {
      const parts = String(e.id || '').split('_');
      const [ns, nm, grp, knd] = parts.length >= 4 ? parts : ['', parts[0] || '', '', parts[1] || ''];
      return { namespace: ns, name: nm, group: grp, kind: knd };
    });
    res.json({
      summary: parseFlux(item, kindKey),
      spec: item.spec || {},
      status: item.status || {},
      conditions: item.status?.conditions || [],
      metadata: {
        annotations: item.metadata?.annotations || {}, labels: item.metadata?.labels || {},
        finalizers: item.metadata?.finalizers || [], creationTimestamp: item.metadata?.creationTimestamp,
      },
      managed,
      events,
    });
  } catch (e) { res.status(500).json({ error: (e.stderr || e.message || '').trim() }); }
});

// Delete a Flux resource.
app.delete('/api/flux/resource/:kindKey/:namespace/:name', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const { kindKey, namespace, name } = req.params;
    const def = FLUX_KINDS[kindKey];
    if (!def) return res.status(400).json({ error: 'Unknown Flux kind' });
    const out = await runKubectl(['delete', def.resource, name, '-n', namespace]);
    cache.clear();
    res.json({ success: true, message: out || 'Deleted' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Trigger an immediate reconciliation (equivalent to `flux reconcile`).
app.post('/api/flux/resource/:kindKey/:namespace/:name/reconcile', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const { kindKey, namespace, name } = req.params;
    const def = FLUX_KINDS[kindKey];
    if (!def) return res.status(400).json({ error: 'Unknown Flux kind' });
    const out = await runKubectl(['annotate', def.resource, name, '-n', namespace,
      `reconcile.fluxcd.io/requestedAt=${new Date().toISOString()}`, '--overwrite']);
    cache.clear();
    res.json({ success: true, message: out || 'Reconciliation requested' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Suspend or resume reconciliation (spec.suspend).
const fluxSuspend = (suspend) => async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const { kindKey, namespace, name } = req.params;
    const def = FLUX_KINDS[kindKey];
    if (!def) return res.status(400).json({ error: 'Unknown Flux kind' });
    const out = await runKubectl(['patch', def.resource, name, '-n', namespace, '--type', 'merge',
      '-p', JSON.stringify({ spec: { suspend } })]);
    cache.clear();
    res.json({ success: true, message: out || (suspend ? 'Suspended' : 'Resumed') });
  } catch (e) { res.status(500).json({ error: e.message }); }
};
app.post('/api/flux/resource/:kindKey/:namespace/:name/suspend', fluxSuspend(true));
app.post('/api/flux/resource/:kindKey/:namespace/:name/resume', fluxSuspend(false));

// ---------------------------------------------------------------------------
// Flagger (progressive delivery) — auto-detected from the flagger.app CRDs.
// Canaries drive a Deployment/DaemonSet through canary, A/B or blue/green
// releases; MetricTemplates and AlertProviders back the analysis.
// ---------------------------------------------------------------------------
const FLAGGER_GROUP = 'flagger.app';
const FLAGGER_KINDS = {
  canary:         { kind: 'Canary',         resource: `canaries.${FLAGGER_GROUP}` },
  metrictemplate: { kind: 'MetricTemplate', resource: `metrictemplates.${FLAGGER_GROUP}` },
  alertprovider:  { kind: 'AlertProvider',  resource: `alertproviders.${FLAGGER_GROUP}` },
};

// Which release strategy a Canary's analysis block selects (see docs.flagger.app
// "Deployment Strategies"): match → A/B, mirror → B/G mirroring, step weights →
// canary, iterations alone → blue/green.
const flaggerStrategy = (a = {}) => {
  if (Array.isArray(a.match) && a.match.length) return 'A/B testing';
  if (a.mirror) return 'Blue/Green mirroring';
  if (a.stepWeight || (a.stepWeights || []).length) return a.sessionAffinity ? 'Canary (session affinity)' : 'Canary';
  if (a.iterations) return 'Blue/Green';
  return 'Canary';
};

const parseCanary = (item) => {
  const spec = item.spec || {};
  const st = item.status || {};
  const a = spec.analysis || spec.canaryAnalysis || {};
  const strategy = flaggerStrategy(a);
  const weighted = strategy.startsWith('Canary');
  const promoted = (st.conditions || []).find((c) => c.type === 'Promoted');
  return {
    kindKey: 'canary', kind: 'Canary',
    name: item.metadata?.name, namespace: item.metadata?.namespace,
    phase: st.phase || 'Initializing',
    suspended: !!spec.suspend,
    skipAnalysis: !!spec.skipAnalysis,
    strategy,
    target: spec.targetRef ? { kind: spec.targetRef.kind || 'Deployment', name: spec.targetRef.name } : null,
    service: spec.service?.name || spec.targetRef?.name || '',
    port: spec.service?.port || null,
    provider: spec.provider || '',
    autoscaler: spec.autoscalerRef?.name || '',
    weight: st.canaryWeight || 0,
    maxWeight: weighted ? (a.maxWeight || (a.stepWeights || []).slice(-1)[0] || 100) : null,
    stepWeight: a.stepWeight || null,
    stepWeights: a.stepWeights || null,
    iterations: st.iterations || 0,
    maxIterations: a.iterations || null,
    failedChecks: st.failedChecks || 0,
    threshold: a.threshold || null,
    interval: a.interval || '',
    message: promoted?.message || '',
    lastTransition: st.lastTransitionTime || promoted?.lastTransitionTime || null,
    createdAt: item.metadata?.creationTimestamp,
  };
};

const parseMetricTemplate = (item) => ({
  kindKey: 'metrictemplate', kind: 'MetricTemplate',
  name: item.metadata?.name, namespace: item.metadata?.namespace,
  provider: item.spec?.provider?.type || '',
  address: item.spec?.provider?.address || '',
  query: item.spec?.query || '',
  createdAt: item.metadata?.creationTimestamp,
});

const parseAlertProvider = (item) => ({
  kindKey: 'alertprovider', kind: 'AlertProvider',
  name: item.metadata?.name, namespace: item.metadata?.namespace,
  type: item.spec?.type || '',
  channel: item.spec?.channel || '',
  username: item.spec?.username || '',
  createdAt: item.metadata?.creationTimestamp,
});

const FLAGGER_PARSE = { canary: parseCanary, metrictemplate: parseMetricTemplate, alertprovider: parseAlertProvider };

app.get('/api/flagger/status', async (req, res) => {
  try {
    if (!kubeConfig) return res.json({ installed: false, kinds: {} });
    const cacheKey = getCacheKey('flagger-status', { ctx: currentContext });
    const cached = getCache(cacheKey);
    if (cached) { res.set('X-Cache', 'HIT'); return res.json(cached); }
    const kinds = {};
    try {
      const api = kubeConfig.makeApiClient(k8s.ApiextensionsV1Api);
      const { items } = await api.listCustomResourceDefinition();
      const names = new Set(items.map((c) => c.metadata?.name));
      for (const [key, def] of Object.entries(FLAGGER_KINDS)) kinds[key] = names.has(def.resource);
    } catch { /* no CRD access → not installed */ }
    const result = { installed: !!kinds.canary, kinds };
    setCache(cacheKey, result, CACHE_TTL.namespaces);
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message, installed: false }); }
});

const listFlaggerKind = async (kindKey) => {
  const def = FLAGGER_KINDS[kindKey];
  if (!def) return [];
  try {
    const { stdout } = await execFileAsync('kubectl', kctl('get', def.resource, '-A', '-o', 'json'),
      { encoding: 'utf-8', maxBuffer: 80 * 1024 * 1024, timeout: 20000 });
    return (JSON.parse(stdout).items || []).map(FLAGGER_PARSE[kindKey]);
  } catch (e) {
    if (/NotFound|doesn't have a resource type|could not find|the server could not find/i.test(e.stderr || e.message || '')) return [];
    throw e;
  }
};

app.get('/api/flagger/resources', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const kindKey = String(req.query.kind || '');
    if (!FLAGGER_KINDS[kindKey]) return res.status(400).json({ error: 'Unknown Flagger kind' });
    const cacheKey = getCacheKey('flagger-res', { ctx: currentContext, kindKey });
    const cached = getCache(cacheKey);
    if (cached) { res.set('X-Cache', 'HIT'); return res.json(cached); }
    const items = await listFlaggerKind(kindKey);
    items.sort((a, b) => `${a.namespace}/${a.name}`.localeCompare(`${b.namespace}/${b.name}`));
    const result = { kind: FLAGGER_KINDS[kindKey].kind, kindKey, resources: items };
    setCache(cacheKey, result, CACHE_TTL.resources);
    res.json(result);
  } catch (e) { res.status(500).json({ error: (e.stderr || e.message || '').trim(), resources: [] }); }
});

// The objects Flagger creates for a Canary (docs: "How it works").
const flaggerGenerated = (c) => {
  if (!c.target) return [];
  const out = [
    { kind: c.target.kind, name: `${c.target.name}-primary`, role: 'Primary (stable)' },
    { kind: c.target.kind, name: c.target.name, role: 'Canary (target)' },
  ];
  if (c.service) {
    out.push({ kind: 'Service', name: c.service, role: 'Apex' });
    out.push({ kind: 'Service', name: `${c.service}-primary`, role: 'Primary' });
    out.push({ kind: 'Service', name: `${c.service}-canary`, role: 'Canary' });
  }
  if (c.autoscaler) out.push({ kind: 'HorizontalPodAutoscaler', name: `${c.autoscaler}-primary`, role: 'Primary autoscaler' });
  return out.map((o) => ({ ...o, namespace: c.namespace }));
};

app.get('/api/flagger/resource/:kindKey/:namespace/:name', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const { kindKey, namespace, name } = req.params;
    const def = FLAGGER_KINDS[kindKey];
    if (!def) return res.status(400).json({ error: 'Unknown Flagger kind' });
    const { stdout } = await execFileAsync('kubectl', kctl('get', def.resource, name, '-n', namespace, '-o', 'json'),
      { encoding: 'utf-8', maxBuffer: 40 * 1024 * 1024, timeout: 15000 });
    const item = JSON.parse(stdout);
    let events = [];
    try {
      const { stdout: ev } = await execFileAsync('kubectl', kctl('get', 'events', '-n', namespace,
        '--field-selector', `involvedObject.name=${name},involvedObject.kind=${def.kind}`, '-o', 'json'),
        { encoding: 'utf-8', maxBuffer: 20 * 1024 * 1024, timeout: 12000 });
      events = (JSON.parse(ev).items || [])
        .map((e) => ({ type: e.type, reason: e.reason, message: e.message, count: e.count || 1, at: e.lastTimestamp || e.eventTime }))
        .sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 40);
    } catch { /* events optional */ }
    const summary = FLAGGER_PARSE[kindKey](item);
    const a = item.spec?.analysis || item.spec?.canaryAnalysis || {};
    res.json({
      summary,
      spec: item.spec || {},
      status: item.status || {},
      conditions: item.status?.conditions || [],
      metadata: {
        annotations: item.metadata?.annotations || {}, labels: item.metadata?.labels || {},
        creationTimestamp: item.metadata?.creationTimestamp,
      },
      analysis: kindKey === 'canary' ? { metrics: a.metrics || [], webhooks: a.webhooks || [], alerts: a.alerts || [], match: a.match || [] } : null,
      generated: kindKey === 'canary' ? flaggerGenerated(summary) : [],
      events,
    });
  } catch (e) { res.status(500).json({ error: (e.stderr || e.message || '').trim() }); }
});

app.delete('/api/flagger/resource/:kindKey/:namespace/:name', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const { kindKey, namespace, name } = req.params;
    const def = FLAGGER_KINDS[kindKey];
    if (!def) return res.status(400).json({ error: 'Unknown Flagger kind' });
    const out = await runKubectl(['delete', def.resource, name, '-n', namespace]);
    cache.clear();
    res.json({ success: true, message: out || 'Deleted' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Canary actions: suspend/resume (spec.suspend), skip/unskip analysis
// (spec.skipAnalysis) and restart — a rollout restart of the target changes its
// pod template, which Flagger treats as a new revision and re-runs the analysis.
const flaggerPatch = (field, value, message) => async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const { namespace, name } = req.params;
    const out = await runKubectl(['patch', FLAGGER_KINDS.canary.resource, name, '-n', namespace, '--type', 'merge',
      '-p', JSON.stringify({ spec: { [field]: value } })]);
    cache.clear();
    res.json({ success: true, message: out || message });
  } catch (e) { res.status(500).json({ error: e.message }); }
};
app.post('/api/flagger/canary/:namespace/:name/suspend', flaggerPatch('suspend', true, 'Suspended'));
app.post('/api/flagger/canary/:namespace/:name/resume', flaggerPatch('suspend', false, 'Resumed'));
app.post('/api/flagger/canary/:namespace/:name/skip-analysis', flaggerPatch('skipAnalysis', true, 'Analysis will be skipped'));
app.post('/api/flagger/canary/:namespace/:name/enable-analysis', flaggerPatch('skipAnalysis', false, 'Analysis enabled'));
app.post('/api/flagger/canary/:namespace/:name/restart', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const { namespace, name } = req.params;
    const { stdout } = await execFileAsync('kubectl', kctl('get', FLAGGER_KINDS.canary.resource, name, '-n', namespace, '-o', 'json'),
      { encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024, timeout: 15000 });
    const ref = JSON.parse(stdout).spec?.targetRef;
    if (!ref?.name) return res.status(400).json({ error: 'Canary has no targetRef' });
    const kind = String(ref.kind || 'Deployment').toLowerCase();
    if (!['deployment', 'daemonset'].includes(kind)) return res.status(400).json({ error: `Cannot restart a ${ref.kind}` });
    const out = await runKubectl(['rollout', 'restart', `${kind}/${ref.name}`, '-n', namespace]);
    cache.clear();
    res.json({ success: true, message: out || 'Restarted. Flagger will start a new analysis.' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

const parseCpuCores = (s) => {
  if (!s || s === '-') return 0;
  if (String(s).endsWith('m')) return parseInt(s) / 1000;
  return parseFloat(s) || 0;
};

// returns bytes
const parseMemBytes = (s) => {
  if (!s || s === '-') return 0;
  const m = String(s).match(/^(\d+(?:\.\d+)?)\s*([KMGTP]i)?$/);
  if (!m) return parseFloat(s) || 0;
  const val = parseFloat(m[1]);
  const unit = m[2];
  const mult = { Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, Pi: 1024 ** 5 };
  return val * (mult[unit] || 1);
};

const emptyClusterResourceUsage = () => ({
  source: null,
  cpuSource: null,
  memorySource: null,
  cpuMilli: null,
  memBytes: null,
  cpuRequestsMilli: null,
  cpuLimitsMilli: null,
  memRequestsBytes: null,
  memLimitsBytes: null
});

app.get('/api/cluster/summary', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });

    const cacheKey = getCacheKey('cluster-summary', {});
    const cachedData = getCache(cacheKey);
    if (cachedData) {
      res.set('X-Cache', 'HIT');
      return res.json(cachedData);
    }

    // Kubernetes version and core objects are independent reads. Metrics are
    // served separately, so their availability does not affect this response.
    let serverVersion = 'unknown';
    let platform = '';
    const coreApi = kubeConfig.makeApiClient(k8s.CoreV1Api);
    const namespacesPromise = loadNamespaceData(coreApi).then(({ data }) => data.namespaces || []);
    const [versionResult, nodesResult, namespacesResult] = await Promise.allSettled([
      kubeConfig.makeApiClient(k8s.VersionApi).getCode(),
      coreApi.listNode(),
      namespacesPromise
    ]);
    if (versionResult.status === 'fulfilled') {
      serverVersion = versionResult.value.gitVersion || 'unknown';
      platform = versionResult.value.platform || '';
    }
    const nodes = nodesResult.status === 'fulfilled' ? (nodesResult.value.items || []).map(formatNode) : [];
    const namespaceItems = namespacesResult.status === 'fulfilled' ? namespacesResult.value : [];

    const nodeSummary = {
      total: nodes.length,
      ready: nodes.filter(n => n.status === 'Ready').length,
      notReady: nodes.filter(n => n.status !== 'Ready').length
    };

    const roles = {};
    let cpuCapacity = 0, cpuAllocatable = 0, memCapacity = 0, memAllocatable = 0;
    const versions = new Set();
    const osImages = new Set();
    for (const n of nodes) {
      String(n.roles || 'worker').split(',').map(r => r.trim()).filter(Boolean).forEach(r => {
        roles[r] = (roles[r] || 0) + 1;
      });
      cpuCapacity += parseCpuCores(n.cpuCapacity);
      cpuAllocatable += parseCpuCores(n.cpuAllocatable);
      memCapacity += parseMemBytes(n.memoryCapacity);
      memAllocatable += parseMemBytes(n.memoryAllocatable);
      if (n.version) versions.add(n.version);
      if (n.os) osImages.add(n.os);
    }

    // Keep response shape compatible when pod counts are already warm, without
    // waiting for a cluster-wide Pod list on this core summary request.
    const resourceUsage = getCache(getCacheKey('cluster-resource-usage', { context: currentContext || '' }))
      || emptyClusterResourceUsage();
    const pods = getCache(getCacheKey('cluster-pods-summary', { context: currentContext || '' }))
      || { total: null, phases: null };
    const result = {
      currentContext: currentContext,
      serverVersion,
      platform,
      contexts: kubeConfig.contexts.map(c => c.name),
      clusters: kubeConfig.clusters.map(c => c.name),
      nodes: nodeSummary,
      roles,
      capacity: {
        cpuCapacity: +cpuCapacity.toFixed(1),
        cpuAllocatable: +cpuAllocatable.toFixed(1),
        memCapacityBytes: memCapacity,
        memAllocatableBytes: memAllocatable
      },
      resourceUsage,
      versions: Array.from(versions),
      osImages: Array.from(osImages),
      pods,
      namespaceCount: namespaceItems.length
    };

    setCache(cacheKey, result, CACHE_TTL.resources);
    res.set('X-Cache', 'MISS');
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/cluster/pods-summary', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });

    const cacheKey = getCacheKey('cluster-pods-summary', { context: currentContext || '' });
    const cachedData = getCache(cacheKey);
    if (cachedData) {
      res.set('X-Cache', 'HIT');
      return res.json({ pods: cachedData });
    }

    const pods = await runSingleFlight(cacheKey, async () => {
      const cached = getCache(cacheKey);
      if (cached) return cached;
      const items = await listClusterPodsInFlight(kubeConfig.makeApiClient(k8s.CoreV1Api));
      const phases = { Running: 0, Pending: 0, Succeeded: 0, Failed: 0, Unknown: 0 };
      for (const pod of items) {
        const phase = pod.status?.phase || 'Unknown';
        phases[phase] = (phases[phase] || 0) + 1;
      }
      const summary = { total: items.length, phases };
      setCache(cacheKey, summary, 10_000);
      return summary;
    });
    res.set('X-Cache', 'MISS');
    res.json({ pods });
  } catch (error) {
    res.status(500).json({ error: error.message, pods: null });
  }
});

app.get('/api/cluster/metrics', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });

    const cacheKey = getCacheKey('cluster-resource-usage', { context: currentContext || '' });
    const cachedData = getCache(cacheKey);
    if (cachedData) {
      res.set('X-Cache', 'HIT');
      return res.json({ resourceUsage: cachedData });
    }

    const resourceUsage = await runSingleFlight(cacheKey, () => getClusterResourceUsage());
    res.set('X-Cache', 'MISS');
    res.json({ resourceUsage });
  } catch (error) {
    res.status(500).json({ error: error.message, resourceUsage: emptyClusterResourceUsage() });
  }
});

const parseCpuMilli = (s) => {
  if (!s) return 0;
  s = String(s);
  if (s.endsWith('n')) return parseFloat(s) / 1e6;   // nanocores
  if (s.endsWith('u')) return parseFloat(s) / 1e3;   // microcores
  if (s.endsWith('m')) return parseFloat(s);         // millicores
  return parseFloat(s) * 1000;                        // cores
};

const fetchMetricsObject = async (plural, namespace, name) => {
  const api = kubeConfig.makeApiClient(k8s.CustomObjectsApi);
  const resource = { group: 'metrics.k8s.io', version: 'v1beta1', plural };
  let request;
  if (name && namespace) {
    request = api.getNamespacedCustomObject({ ...resource, namespace, name });
  } else if (name) {
    request = api.getClusterCustomObject({ ...resource, name });
  } else if (namespace) {
    request = api.listNamespacedCustomObject({ ...resource, namespace });
  } else {
    request = api.listClusterCustomObject(resource);
  }
  let timeoutId;
  const timeout = new Promise((resolve, reject) => {
    timeoutId = setTimeout(() => reject(new Error('Metrics API request timed out')), 10_000);
  });
  let response;
  try {
    response = await Promise.race([request, timeout]);
  } finally {
    clearTimeout(timeoutId);
  }
  return response?.body ?? response;
};

// Optional cost integrations are discovered in the active kube context. The
// app only reads from their HTTP APIs; it never installs or changes either
// OpenCost or Kubecost.
const COST_WINDOWS = new Set(['24h', '7d', '30d', 'today', 'lastweek', 'month']);
const COST_AGGREGATES = new Set(['cluster', 'namespace', 'controller', 'node']);
const K8S_DNS_LABEL = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;

const detectCostService = async ({ force = false } = {}) => {
  const cacheKey = getCacheKey('cost-service', { context: currentContext || '' });
  const cached = force ? null : getCache(cacheKey);
  if (cached) return cached;
  if (!kubeConfig) return { installed: false };

  const { stdout } = await execFileAsync('kubectl', kctl('get', 'services', '--all-namespaces', '-o', 'json'), {
    encoding: 'utf-8', maxBuffer: 16 * 1024 * 1024, timeout: 15000
  });
  const services = JSON.parse(stdout).items || [];
  const matches = [];
  for (const svc of services) {
    const metadata = svc.metadata || {};
    const labels = metadata.labels || {};
    const serviceName = String(metadata.name || '').toLowerCase();
    if (/prometheus|grafana|exporter|operator|node-exporter/.test(serviceName)) continue;
    const identity = [metadata.name, labels['app.kubernetes.io/name'], labels.app, labels['app.kubernetes.io/instance']]
      .filter(Boolean).join(' ').toLowerCase();
    const provider = /opencost/.test(identity) ? 'opencost' : /kubecost|cost-analyzer/.test(identity) ? 'kubecost' : null;
    if (!provider) continue;

    const ports = svc.spec?.ports || [];
    const preferredPort = provider === 'opencost' ? 9003 : 9090;
    const port = ports.find((p) => Number(p.port) === preferredPort)
      || ports.find((p) => Number(p.targetPort) === preferredPort)
      || ports.find((p) => Number(p.port) === 9003)
      || ports.find((p) => Number(p.targetPort) === 9003);
    if (!port?.port) continue;
    const useKubecostFrontend = provider === 'kubecost' && (Number(port.port) === 9090 || Number(port.targetPort) === 9090);
    matches.push({
      installed: true,
      provider,
      namespace: metadata.namespace,
      service: metadata.name,
      port: Number(port.port),
      apiPath: useKubecostFrontend ? 'model/allocation' : 'allocation'
    });
  }

  // Prefer an explicit OpenCost service, then the canonical Kubecost analyzer.
  matches.sort((a, b) => {
    const rank = (x) => x.provider === 'opencost'
      ? (x.service === 'opencost' ? 0 : 1)
      : /cost-analyzer/.test(x.service) ? 2 : /kubecost-frontend/.test(x.service) ? 3 : 4;
    return rank(a) - rank(b);
  });
  const result = matches[0] || { installed: false };
  setCache(cacheKey, result, 60_000);
  return result;
};

const detectPrometheusService = async ({ force = false } = {}) => {
  const cacheKey = getCacheKey('prometheus-service', { context: currentContext || '' });
  const cached = force ? null : getCache(cacheKey);
  if (cached) return cached;
  if (!kubeConfig) return { installed: false };

  return runSingleFlight(`prometheus-service:${cacheKey}`, async () => {
  const refreshedCache = force ? null : getCache(cacheKey);
  if (refreshedCache) return refreshedCache;

  const [servicesResult, endpointResult] = await Promise.all([
    execFileAsync('kubectl', kctl('get', 'services', '--all-namespaces', '-o', 'json'), {
      encoding: 'utf-8', maxBuffer: 16 * 1024 * 1024, timeout: 15000
    }),
    execFileAsync('kubectl', kctl('get', 'endpointslices', '--all-namespaces', '-o', 'json'), {
      encoding: 'utf-8', maxBuffer: 16 * 1024 * 1024, timeout: 15000
    }).catch(() => execFileAsync('kubectl', kctl('get', 'endpoints', '--all-namespaces', '-o', 'json'), {
      encoding: 'utf-8', maxBuffer: 16 * 1024 * 1024, timeout: 15000
    }))
  ]);
  const services = JSON.parse(servicesResult.stdout).items || [];
  let endpointItems = JSON.parse(endpointResult.stdout).items || [];
  if (!endpointItems.length) {
    try {
      const { stdout } = await execFileAsync('kubectl', kctl('get', 'endpoints', '--all-namespaces', '-o', 'json'), {
        encoding: 'utf-8', maxBuffer: 16 * 1024 * 1024, timeout: 15000
      });
      endpointItems = JSON.parse(stdout).items || [];
    } catch { /* EndpointSlices are preferred; a cluster may not expose legacy Endpoints */ }
  }
  const readyServices = new Set();
  for (const item of endpointItems) {
    const metadata = item.metadata || {};
    const serviceName = item.kind === 'EndpointSlice'
      ? metadata.labels?.['kubernetes.io/service-name']
      : metadata.name;
    if (!serviceName || !metadata.namespace) continue;
    const hasReadyAddress = item.kind === 'EndpointSlice'
      ? (item.endpoints || []).some((endpoint) => endpoint.conditions?.ready !== false && endpoint.addresses?.length)
      : (item.subsets || []).some((subset) => subset.addresses?.length);
    if (hasReadyAddress) readyServices.add(`${metadata.namespace}/${serviceName}`);
  }

  const matches = [];
  for (const svc of services) {
    const metadata = svc.metadata || {};
    const labels = metadata.labels || {};
    const identity = [metadata.name, labels['app.kubernetes.io/name'], labels.app, labels['app.kubernetes.io/instance']]
      .filter(Boolean).join(' ').toLowerCase();
    if (!/prometheus/.test(identity) || /blackbox|exporter|operator|alertmanager|grafana|node-exporter/.test(identity)) continue;
    if (!readyServices.has(`${metadata.namespace}/${metadata.name}`)) continue;

    const ports = svc.spec?.ports || [];
    const port = ports.find((candidate) => Number(candidate.port) === 9090)
      || ports.find((candidate) => Number(candidate.port) === 80);
    if (!port?.port) continue;
    matches.push({
      installed: true,
      ready: true,
      namespace: metadata.namespace,
      service: metadata.name,
      port: Number(port.port),
      endpoint: `http://${metadata.name}.${metadata.namespace}.svc.cluster.local:${Number(port.port)}`,
      headless: svc.spec?.clusterIP === 'None'
    });
  }

  matches.sort((a, b) => Number(a.headless) - Number(b.headless)
    || Number(b.port === 9090) - Number(a.port === 9090)
    || a.service.localeCompare(b.service));
  const result = matches[0] || { installed: false };
  if (result.installed) {
    try {
      const probePath = `/api/v1/namespaces/${result.namespace}/services/${result.service}:${result.port}/proxy/api/v1/status/buildinfo`;
      const { stdout } = await execFileAsync('kubectl', kctl('get', '--raw', probePath), {
        encoding: 'utf-8', maxBuffer: 1024 * 1024, timeout: 8000
      });
      const buildInfo = JSON.parse(stdout);
      result.apiReachable = buildInfo.status === 'success';
      result.version = buildInfo.data?.version || null;
    } catch {
      result.apiReachable = false;
    }
    delete result.headless;
  }
  setCache(cacheKey, result, result.installed ? 120_000 : 30_000);
  return result;
  });
};

const inspectOpenCostDataSource = async (costService) => {
  if (!costService?.installed || costService.provider !== 'opencost' || costService.manual) return null;
  try {
    const { stdout } = await execFileAsync('kubectl', kctl(
      'get', 'deployment', costService.service, '-n', costService.namespace, '-o', 'json'
    ), { encoding: 'utf-8', maxBuffer: 4 * 1024 * 1024, timeout: 10000 });
    const deployment = JSON.parse(stdout);
    const env = deployment.spec?.template?.spec?.containers?.flatMap((container) => container.env || []) || [];
    const prometheusEndpoint = env.find((entry) => entry.name === 'PROMETHEUS_SERVER_ENDPOINT')?.value || '';
    const collectorDataSourceEnabled = env.find((entry) => entry.name === 'COLLECTOR_DATA_SOURCE_ENABLED')?.value === 'true';
    return { prometheusEndpoint, collectorDataSourceEnabled };
  } catch {
    return null;
  }
};

const resolveCostService = async (query = {}) => {
  const fields = ['provider', 'namespace', 'service', 'port'];
  const supplied = fields.filter((field) => query[field] != null && query[field] !== '');
  if (!supplied.length) return detectCostService({ force: query.refresh === '1' });
  if (supplied.length !== fields.length) throw new Error('Manual setup needs provider, namespace, Service name, and port.');

  const provider = String(query.provider).toLowerCase();
  const namespace = String(query.namespace);
  const service = String(query.service);
  const port = Number(query.port);
  if (!['opencost', 'kubecost'].includes(provider)) throw new Error('Provider must be OpenCost or Kubecost.');
  if (!K8S_DNS_LABEL.test(namespace) || !K8S_DNS_LABEL.test(service)) throw new Error('Namespace and Service must be valid Kubernetes DNS names.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Service port must be an integer from 1 to 65535.');

  return {
    installed: true, provider, namespace, service, port,
    apiPath: provider === 'kubecost' && port === 9090 ? 'model/allocation' : 'allocation',
    manual: true
  };
};

const costNumber = (value) => {
  const n = typeof value === 'number' ? value : Number.parseFloat(value);
  return Number.isFinite(n) ? n : 0;
};

const normalizeCostAllocation = (payload) => {
  const sets = Array.isArray(payload?.data) ? payload.data : payload?.data ? [payload.data] : [];
  const rows = new Map();
  const costFields = ['cpuCost', 'gpuCost', 'memoryCost', 'pvCost', 'networkCost', 'loadBalancerCost', 'sharedCost', 'externalCost'];

  for (const set of sets) {
    const allocations = set?.allocations && typeof set.allocations === 'object' ? set.allocations : set;
    if (!allocations || typeof allocations !== 'object' || Array.isArray(allocations)) continue;
    for (const [name, allocation] of Object.entries(allocations)) {
      if (!allocation || typeof allocation !== 'object') continue;
      const row = rows.get(name) || { name, ...Object.fromEntries(costFields.map((field) => [field, 0])), totalCost: 0 };
      row.cpuCost += costNumber(allocation.cpuCost);
      row.gpuCost += costNumber(allocation.gpuCost);
      row.memoryCost += costNumber(allocation.ramCost ?? allocation.memoryCost);
      row.pvCost += costNumber(allocation.pvCost ?? allocation.storageCost);
      row.networkCost += costNumber(allocation.networkCost);
      row.loadBalancerCost += costNumber(allocation.loadBalancerCost);
      row.sharedCost += costNumber(allocation.sharedCost);
      row.externalCost += costNumber(allocation.externalCost);
      const providedTotal = allocation.totalCost;
      row.totalCost += providedTotal == null
        ? costNumber(allocation.cpuCost) + costNumber(allocation.gpuCost)
          + costNumber(allocation.ramCost ?? allocation.memoryCost)
          + costNumber(allocation.pvCost ?? allocation.storageCost)
          + costNumber(allocation.networkCost) + costNumber(allocation.loadBalancerCost)
          + costNumber(allocation.sharedCost) + costNumber(allocation.externalCost)
        : costNumber(providedTotal);
      rows.set(name, row);
    }
  }

  const allocations = [...rows.values()].sort((a, b) => b.totalCost - a.totalCost);
  return {
    allocations,
    totalCost: allocations.reduce((sum, row) => sum + row.totalCost, 0),
    currency: 'USD'
  };
};

// Cost over time: keep each time bucket separate (accumulate=false) instead of
// summing them like normalizeCostAllocation. Returns one point per step with its
// window and total cost (idle bucket included, matching the Overview total).
// Idle / unallocated buckets aren't real namespaces — keep them out of the
// per-namespace breakdown (idle is surfaced separately as a KPI).
const isSyntheticCostName = (name) => /^__(idle|unallocated|unmounted)__/.test(String(name || ''));

const normalizeCostSeries = (payload) => {
  const sets = Array.isArray(payload?.data) ? payload.data : payload?.data ? [payload.data] : [];
  const costFields = ['cpuCost', 'gpuCost', 'ramCost', 'memoryCost', 'pvCost', 'storageCost', 'networkCost', 'loadBalancerCost', 'sharedCost', 'externalCost'];
  const points = [];
  const totals = new Map(); // namespace -> total cost across the whole window
  for (const set of sets) {
    const allocations = set?.allocations && typeof set.allocations === 'object' ? set.allocations : set;
    if (!allocations || typeof allocations !== 'object' || Array.isArray(allocations)) continue;
    const costs = {}; // namespace -> cost in this bucket
    let total = 0;
    let start = null;
    let end = null;
    for (const [name, allocation] of Object.entries(allocations)) {
      if (!allocation || typeof allocation !== 'object' || isSyntheticCostName(name)) continue;
      const provided = allocation.totalCost;
      const cost = provided == null
        ? costFields.reduce((sum, f) => sum + costNumber(allocation[f]), 0)
        : costNumber(provided);
      costs[name] = (costs[name] || 0) + cost;
      total += cost;
      totals.set(name, (totals.get(name) || 0) + cost);
      const w = allocation.window || {};
      if (w.start && (!start || w.start < start)) start = w.start;
      if (w.end && (!end || w.end > end)) end = w.end;
    }
    // Skip padding buckets that carry neither a window nor any cost.
    if (!start && total === 0) continue;
    points.push({ start, end, total, costs });
  }
  points.sort((a, b) => new Date(a.start || 0) - new Date(b.start || 0));
  const namespaces = [...totals.entries()]
    .map(([name, totalCost]) => ({ name, totalCost }))
    .sort((a, b) => b.totalCost - a.totalCost);
  return {
    series: points,
    namespaces,
    totalCost: namespaces.reduce((sum, n) => sum + n.totalCost, 0),
    currency: 'USD'
  };
};

const fetchCostApiThroughPortForward = (service, requestPath) => new Promise((resolve, reject) => {
  const proc = spawn('kubectl', kctl(
    'port-forward', '-n', service.namespace, `svc/${service.service}`, `:${service.port}`
  ), { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  let localPort = null;
  let settled = false;
  let startTimer;
  const cleanup = () => {
    clearTimeout(startTimer);
    try { proc.kill(); } catch { /* process may already have exited */ }
  };
  const finish = (fn, value) => {
    if (settled) return;
    settled = true;
    cleanup();
    fn(value);
  };
  const startRequest = () => {
    if (localPort || settled) return;
    const match = output.match(/Forwarding from 127\.0\.0\.1:(\d+)/);
    if (!match) return;
    localPort = Number(match[1]);
    clearTimeout(startTimer);

    const request = http.get({ hostname: '127.0.0.1', port: localPort, path: requestPath }, (response) => {
      const chunks = [];
      let bytes = 0;
      response.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > 30 * 1024 * 1024) {
          request.destroy(new Error('Cost API response exceeded 30 MiB.'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf-8');
        if (response.statusCode < 200 || response.statusCode >= 300) {
          finish(reject, new Error(`Cost API returned HTTP ${response.statusCode}: ${body.slice(0, 300)}`));
          return;
        }
        finish(resolve, body);
      });
    });
    request.setTimeout(25000, () => request.destroy(new Error('Timed out waiting for the cost API response.')));
    request.on('error', (error) => finish(reject, error));
  };

  proc.stdout.on('data', (data) => { output += data.toString(); startRequest(); });
  proc.stderr.on('data', (data) => { output += data.toString(); startRequest(); });
  proc.on('error', (error) => finish(reject, error));
  proc.on('exit', (code) => {
    if (!settled) finish(reject, new Error(output.trim() || `kubectl port-forward exited with code ${code}`));
  });
  startTimer = setTimeout(() => finish(reject, new Error('Timed out starting cost API port-forward.')), 10000);
});

const fetchCostApi = async (service, requestPath, { proxyOnly = false, timeout = 6000 } = {}) => {
  const proxyPath = `/api/v1/namespaces/${service.namespace}/services/${service.service}:${service.port}/proxy${requestPath}`;
  try {
    const { stdout } = await execFileAsync('kubectl', kctl('get', '--raw', proxyPath), {
      encoding: 'utf-8', maxBuffer: 30 * 1024 * 1024, timeout
    });
    return { stdout, transport: 'service-proxy' };
  } catch (proxyError) {
    // `proxyOnly` skips the (slow) port-forward fallback — used for best-effort
    // calls that must fail fast rather than block the request.
    if (proxyOnly) throw proxyError;
    try {
      const stdout = await fetchCostApiThroughPortForward(service, requestPath);
      return { stdout, transport: 'port-forward' };
    } catch (forwardError) {
      throw new Error(`Service proxy failed (${proxyError.message}); port-forward fallback failed (${forwardError.message})`);
    }
  }
};

const prometheusString = (value) => JSON.stringify(String(value));

const queryPrometheusInstant = async (expression) => {
  const prometheus = await detectPrometheusService().catch(() => null);
  if (!prometheus?.installed || !prometheus.apiReachable) return null;

  const cacheKey = getCacheKey('prometheus-instant-query', {
    context: currentContext || '', namespace: prometheus.namespace,
    service: prometheus.service, port: prometheus.port, expression
  });
  const cached = getCache(cacheKey);
  if (cached) return cached.result;

  return runSingleFlight(cacheKey, async () => {
  const refreshedCache = getCache(cacheKey);
  if (refreshedCache) return refreshedCache.result;
  try {
    const query = new URLSearchParams({ query: expression }).toString();
    const proxyPath = `/api/v1/namespaces/${prometheus.namespace}/services/${prometheus.service}:${prometheus.port}/proxy/api/v1/query?${query}`;
    const { stdout } = await execFileAsync('kubectl', kctl('get', '--raw', proxyPath), {
      encoding: 'utf-8', maxBuffer: 8 * 1024 * 1024, timeout: 6000
    });
    const payload = JSON.parse(stdout);
    const result = payload.status === 'success' && Array.isArray(payload.data?.result)
      ? payload.data.result
      : null;
    // The UI refreshes every few seconds. Reuse one fresh Prometheus sample
    // across those polls instead of spawning another kubectl process each time.
    setCache(cacheKey, { result }, result?.length ? 5000 : 8000);
    return result;
  } catch {
    setCache(cacheKey, { result: null }, 5000);
    return null;
  }
  });
};

const queryPrometheusRange = async (expression, { start, end, step }, prometheus) => {
  if (!prometheus?.installed || !prometheus.apiReachable) return null;
  const cacheKey = getCacheKey('prometheus-range-query', {
    context: currentContext || '', namespace: prometheus.namespace,
    service: prometheus.service, port: prometheus.port,
    expression, start, end, step
  });
  const cached = getCache(cacheKey);
  if (cached) return cached.result;

  return runSingleFlight(cacheKey, async () => {
    const refreshedCache = getCache(cacheKey);
    if (refreshedCache) return refreshedCache.result;
    try {
      const query = new URLSearchParams({ query: expression, start: String(start), end: String(end), step: String(step) }).toString();
      const proxyPath = `/api/v1/namespaces/${prometheus.namespace}/services/${prometheus.service}:${prometheus.port}/proxy/api/v1/query_range?${query}`;
      const { stdout } = await execFileAsync('kubectl', kctl('get', '--raw', proxyPath), {
        encoding: 'utf-8', maxBuffer: 16 * 1024 * 1024, timeout: 10000
      });
      const payload = JSON.parse(stdout);
      const result = payload.status === 'success' && Array.isArray(payload.data?.result)
        ? payload.data.result
        : null;
      setCache(cacheKey, { result }, result?.length ? Math.min(30_000, step * 1000) : 10_000);
      return result;
    } catch {
      setCache(cacheKey, { result: null }, 10_000);
      return null;
    }
  });
};

const prometheusSampleValue = (sample) => {
  const value = Number(sample?.value?.[1]);
  return Number.isFinite(value) ? value : null;
};

// Try the preferred Prometheus query first, but avoid making the user wait on
// a slow service proxy when the Kubernetes Metrics API can answer sooner.
// The Prometheus request keeps running after an API response and fills its
// query cache for the next poll.
const raceMetricsSources = async ({ prometheusPromise, loadMetricsApi, isPrometheusComplete, isMetricsApiUsable }) => {
  let metricsApiPromise;
  const getMetricsApi = () => {
    if (!metricsApiPromise) {
      metricsApiPromise = Promise.resolve().then(loadMetricsApi).catch(() => null);
    }
    return metricsApiPromise;
  };

  let fallbackTimer;
  const fastMetricsApi = new Promise((resolve) => {
    fallbackTimer = setTimeout(async () => {
      const metricsApi = await getMetricsApi();
      if (isMetricsApiUsable(metricsApi)) resolve({ source: 'metrics-api', metricsApi });
    }, 350);
  });
  const prometheusResult = Promise.resolve(prometheusPromise).catch(() => null).then(async (prometheus) => {
    if (isPrometheusComplete(prometheus)) return { source: 'prometheus', prometheus, metricsApi: null };
    return { source: 'combined', prometheus, metricsApi: await getMetricsApi() };
  });

  const result = await Promise.race([prometheusResult, fastMetricsApi]);
  clearTimeout(fallbackTimer);
  return result;
};

const getPrometheusPodUsage = async (namespace, pod) => {
  const selector = `namespace=${prometheusString(namespace)},pod=${prometheusString(pod)},container!="",container!="POD"`;
  const expression = [
    `label_replace(max by (container) (rate(container_cpu_usage_seconds_total{${selector}}[5m])) * 1000, "resource", "cpu", "container", ".+")`,
    `label_replace(max by (container) (container_memory_working_set_bytes{${selector}}), "resource", "memory", "container", ".+")`
  ].join(' or ');
  const samples = await queryPrometheusInstant(expression);
  if (!samples) return null;

  const byContainer = new Map();
  for (const sample of samples) {
    const container = sample.metric?.container;
    const value = prometheusSampleValue(sample);
    if (!container || value == null) continue;
    const row = byContainer.get(container) || { name: container, cpuMilli: null, memBytes: null };
    if (sample.metric?.resource === 'cpu') row.cpuMilli = value;
    if (sample.metric?.resource === 'memory') row.memBytes = value;
    byContainer.set(container, row);
  }
  const containers = [...byContainer.values()];
  return {
    containers,
    hasCpu: containers.some((container) => container.cpuMilli != null),
    hasMemory: containers.some((container) => container.memBytes != null)
  };
};

const getPrometheusNodeUsage = async (node, name) => {
  const addresses = (node?.status?.addresses || []).map((address) => address.address).filter(Boolean);
  const targets = [...new Set([name, ...addresses])];
  const instanceRegex = `^(${targets.map((value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(:10250|:9100)?$`;
  const selector = `instance=~${prometheusString(instanceRegex)}`;
  const withResource = (query, resource) => `label_replace(${query}, "resource", "${resource}", "instance", ".+")`;
  const expression = [
    withResource(`sum by (instance) (rate(node_cpu_usage_seconds_total{${selector}}[5m])) * 1000`, 'cpuKubelet'),
    withResource(`max by (instance) (node_memory_working_set_bytes{${selector}})`, 'memoryKubelet'),
    withResource(`sum by (instance) (rate(node_cpu_seconds_total{${selector},mode!="idle",mode!="iowait"}[5m])) * 1000`, 'cpuNodeExporter'),
    withResource(`max by (instance) (node_memory_MemTotal_bytes{${selector}} - node_memory_MemAvailable_bytes{${selector}})`, 'memoryNodeExporter')
  ].join(' or ');
  const samples = await queryPrometheusInstant(expression);
  if (!samples) return null;

  const values = new Map();
  for (const sample of samples) {
    const resource = sample.metric?.resource;
    const value = prometheusSampleValue(sample);
    if (!resource || value == null) continue;
    const current = values.get(resource) || [];
    current.push(value);
    values.set(resource, current);
  }
  const best = (primary, fallback) => {
    const candidates = values.get(primary)?.length ? values.get(primary) : values.get(fallback);
    return candidates?.length ? Math.max(...candidates) : null;
  };
  const cpuMilli = best('cpuKubelet', 'cpuNodeExporter');
  const memBytes = best('memoryKubelet', 'memoryNodeExporter');
  return {
    cpuMilli,
    memBytes,
    cpuSource: cpuMilli == null ? null : values.get('cpuKubelet')?.length ? 'Prometheus · kubelet' : 'Prometheus · node-exporter',
    memorySource: memBytes == null ? null : values.get('memoryKubelet')?.length ? 'Prometheus · kubelet' : 'Prometheus · node-exporter'
  };
};

const METRIC_HISTORY_PERIODS = {
  '15m': 15 * 60,
  '1h': 60 * 60,
  '6h': 6 * 60 * 60,
  '24h': 24 * 60 * 60,
  '7d': 7 * 24 * 60 * 60
};

const metricHistoryWindow = (period) => {
  const durationSeconds = METRIC_HISTORY_PERIODS[period];
  if (!durationSeconds) return null;
  const step = Math.max(15, Math.ceil(durationSeconds / 180));
  const end = Math.floor(Math.floor(Date.now() / 1000) / step) * step;
  return { start: end - durationSeconds, end, step };
};

const metricHistoryExpression = (kind, namespace, name, node) => {
  if (kind === 'pod') {
    const selector = `namespace=${prometheusString(namespace)},pod=${prometheusString(name)},container!="",container!="POD"`;
    return [
      `label_replace(sum by (namespace) (max by (container, namespace) (rate(container_cpu_usage_seconds_total{${selector}}[5m]))) * 1000, "resource", "cpu", "namespace", ".+")`,
      `label_replace(sum by (namespace) (max by (container, namespace) (container_memory_working_set_bytes{${selector}})), "resource", "memory", "namespace", ".+")`
    ].join(' or ');
  }

  const addresses = (node?.status?.addresses || []).map((address) => address.address).filter(Boolean);
  const targets = [...new Set([name, ...addresses])];
  const instanceRegex = `^(${targets.map((value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(:10250|:9100)?$`;
  const selector = `instance=~${prometheusString(instanceRegex)}`;
  const withResource = (query, resource) => `label_replace(${query}, "resource", "${resource}", "instance", ".+")`;
  return [
    withResource(`sum by (instance) (rate(node_cpu_usage_seconds_total{${selector}}[5m])) * 1000`, 'cpuKubelet'),
    withResource(`max by (instance) (node_memory_working_set_bytes{${selector}})`, 'memoryKubelet'),
    withResource(`sum by (instance) (rate(node_cpu_seconds_total{${selector},mode!="idle",mode!="iowait"}[5m])) * 1000`, 'cpuNodeExporter'),
    withResource(`max by (instance) (node_memory_MemTotal_bytes{${selector}} - node_memory_MemAvailable_bytes{${selector}})`, 'memoryNodeExporter')
  ].join(' or ');
};

const normalizeMetricHistory = (kind, series) => {
  const byTimestamp = new Map();
  for (const row of series || []) {
    const resource = row.metric?.resource;
    if (!resource) continue;
    for (const [timestamp, rawValue] of row.values || []) {
      const value = Number(rawValue);
      if (!Number.isFinite(value)) continue;
      const key = Number(timestamp);
      const values = byTimestamp.get(key) || new Map();
      const samples = values.get(resource) || [];
      samples.push(value);
      values.set(resource, samples);
      byTimestamp.set(key, values);
    }
  }

  const maxValue = (values) => values?.length ? Math.max(...values) : null;
  return [...byTimestamp.entries()].sort(([a], [b]) => a - b).map(([timestamp, values]) => {
    const best = (primary, fallback) => maxValue(values.get(primary)) ?? maxValue(values.get(fallback));
    return {
      timestamp: new Date(timestamp * 1000).toISOString(),
      cpuMilli: kind === 'pod' ? maxValue(values.get('cpu')) : best('cpuKubelet', 'cpuNodeExporter'),
      memBytes: kind === 'pod' ? maxValue(values.get('memory')) : best('memoryKubelet', 'memoryNodeExporter')
    };
  });
};

const loadMetricHistory = async ({ kind, namespace, name, period }) => {
  const window = metricHistoryWindow(period);
  if (!window) return { available: false, points: [], message: 'Unsupported time range.' };
  const prometheus = await detectPrometheusService().catch(() => null);
  if (!prometheus?.installed || !prometheus.apiReachable) {
    return {
      available: false,
      points: [],
      message: 'Historical metrics require a reachable Prometheus. Metrics API only provides current values.'
    };
  }

  let node = null;
  if (kind === 'node') {
    try {
      node = await kubeConfig.makeApiClient(k8s.CoreV1Api).readNode({ name });
    } catch {
      return { available: false, points: [], message: 'Unable to read node metadata for its metrics query.' };
    }
  }

  const expression = metricHistoryExpression(kind, namespace, name, node);
  const series = await queryPrometheusRange(expression, window, prometheus);
  if (!series) {
    return { available: false, points: [], message: 'Prometheus did not return historical metrics.' };
  }
  const points = normalizeMetricHistory(kind, series);
  return {
    available: true,
    source: 'Prometheus',
    period,
    stepSeconds: window.step,
    points,
    message: points.length ? null : 'No samples found for this resource in the selected period.'
  };
};

const sendMetricHistory = async (req, res, kind, namespace, name) => {
  if (!kubeConfig) return res.status(400).json({ available: false, points: [], message: 'No kubeconfig loaded.' });
  const period = String(req.query.period || '1h');
  if (!METRIC_HISTORY_PERIODS[period]) {
    return res.status(400).json({ available: false, points: [], message: 'Unsupported time range.' });
  }
  const cacheKey = getCacheKey('metric-history', {
    context: currentContext || '', kind, namespace: namespace || '', name, period
  });
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);

  try {
    const history = await runSingleFlight(cacheKey, async () => {
      const refreshed = getCache(cacheKey);
      if (refreshed) return refreshed;
      const result = await loadMetricHistory({ kind, namespace, name, period });
      setCache(cacheKey, result, result.available ? 20_000 : 10_000);
      return result;
    });
    res.json(history);
  } catch (error) {
    res.status(500).json({ available: false, points: [], message: error.message });
  }
};

app.get('/api/metrics/history/pod/:namespace/:pod', (req, res) => (
  sendMetricHistory(req, res, 'pod', req.params.namespace, req.params.pod)
));

app.get('/api/metrics/history/node/:name', (req, res) => (
  sendMetricHistory(req, res, 'node', null, req.params.name)
));

// Current usage for every node, used by the Nodes table meters.
app.get('/api/metrics/nodes', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const cacheKey = getCacheKey('metric-response-nodes', { context: currentContext || '' });
    const cached = getCache(cacheKey);
    if (cached) return res.json(cached);

    const coreApi = kubeConfig.makeApiClient(k8s.CoreV1Api);
    const filesystemSelector = 'mountpoint="/",fstype!~"rootfs|tmpfs|overlay|squashfs"';
    const withResource = (query, resource) => `label_replace(${query}, "resource", "${resource}", "instance", ".+")`;
    const expression = [
      withResource('sum by (instance) (rate(node_cpu_usage_seconds_total[5m])) * 1000', 'cpuKubelet'),
      withResource('max by (instance) (node_memory_working_set_bytes)', 'memoryKubelet'),
      withResource('sum by (instance) (rate(node_cpu_seconds_total{mode!="idle",mode!="iowait"}[5m])) * 1000', 'cpuNodeExporter'),
      withResource('max by (instance) (node_memory_MemTotal_bytes - node_memory_MemAvailable_bytes)', 'memoryNodeExporter'),
      withResource(`max by (instance) (node_filesystem_size_bytes{${filesystemSelector}} - node_filesystem_avail_bytes{${filesystemSelector}})`, 'diskUsed'),
      withResource(`max by (instance) (node_filesystem_size_bytes{${filesystemSelector}})`, 'diskCapacity')
    ].join(' or ');

    const [nodeResponse, prometheusSamples, metricsApi] = await Promise.all([
      coreApi.listNode(),
      queryPrometheusInstant(expression).catch(() => null),
      (async () => {
        let timeout;
        try {
          return await Promise.race([
            fetchMetricsObject('nodes').catch(() => null),
            new Promise((resolve) => { timeout = setTimeout(() => resolve(null), 3500); })
          ]);
        } finally {
          clearTimeout(timeout);
        }
      })()
    ]);

    const items = nodeResponse.items || [];
    const apiByName = new Map((metricsApi?.items || []).map((item) => [item.metadata?.name, item]));
    const prometheusByNode = new Map();
    for (const sample of prometheusSamples || []) {
      const instance = String(sample.metric?.instance || '');
      const host = instance.replace(/:\d+$/, '');
      const node = items.find((item) => {
        const targets = [item.metadata?.name, ...(item.status?.addresses || []).map((address) => address.address)];
        return targets.some((target) => target && (target === host || instance === target || instance.startsWith(`${target}:`)));
      });
      const resource = sample.metric?.resource;
      const value = prometheusSampleValue(sample);
      if (!node || !resource || value == null) continue;
      const values = prometheusByNode.get(node.metadata.name) || {};
      values[resource] = Math.max(values[resource] ?? -Infinity, value);
      prometheusByNode.set(node.metadata.name, values);
    }

    const metrics = Object.fromEntries(items.map((node) => {
      const name = node.metadata.name;
      const apiUsage = apiByName.get(name)?.usage || {};
      const prometheusUsage = prometheusByNode.get(name) || {};
      const capacity = node.status?.capacity || {};
      const cpuMilli = prometheusUsage.cpuKubelet ?? prometheusUsage.cpuNodeExporter
        ?? (apiUsage.cpu == null ? null : parseCpuMilli(apiUsage.cpu));
      const memBytes = prometheusUsage.memoryKubelet ?? prometheusUsage.memoryNodeExporter
        ?? (apiUsage.memory == null ? null : parseMemBytes(apiUsage.memory));
      return [name, {
        cpuMilli,
        memBytes,
        diskUsedBytes: prometheusUsage.diskUsed ?? null,
        cpuCapacityMilli: parseCpuMilli(capacity.cpu),
        memCapacityBytes: parseResourceMemoryBytes(capacity.memory),
        diskCapacityBytes: prometheusUsage.diskCapacity
          ?? (capacity['ephemeral-storage'] == null ? null : parseResourceMemoryBytes(capacity['ephemeral-storage']))
      }];
    }));
    const result = { metrics };
    setCache(cacheKey, result, 5000);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message, metrics: {} });
  }
});

const getPrometheusClusterUsage = async () => {
  const expression = [
    'label_replace(sum(rate(node_cpu_usage_seconds_total[5m])) * 1000, "resource", "cpuKubelet", "__name__", ".*")',
    'label_replace(sum(node_memory_working_set_bytes), "resource", "memoryKubelet", "__name__", ".*")',
    'label_replace(sum(rate(node_cpu_seconds_total{mode!="idle",mode!="iowait"}[5m])) * 1000, "resource", "cpuNodeExporter", "__name__", ".*")',
    'label_replace(sum(node_memory_MemTotal_bytes - node_memory_MemAvailable_bytes), "resource", "memoryNodeExporter", "__name__", ".*")'
  ].join(' or ');
  const samples = await queryPrometheusInstant(expression);
  const byResource = new Map();
  for (const sample of samples || []) {
    const resource = sample.metric?.resource;
    const value = prometheusSampleValue(sample);
    if (resource && value != null) byResource.set(resource, value);
  }
  const cpuKubelet = byResource.get('cpuKubelet') ?? null;
  const memKubelet = byResource.get('memoryKubelet') ?? null;
  const cpuNodeExporter = byResource.get('cpuNodeExporter') ?? null;
  const memNodeExporter = byResource.get('memoryNodeExporter') ?? null;
  const cpuMilli = cpuKubelet ?? cpuNodeExporter;
  const memBytes = memKubelet ?? memNodeExporter;
  return {
    cpuMilli,
    memBytes,
    cpuSource: cpuMilli == null ? null : cpuKubelet != null ? 'Prometheus · kubelet' : 'Prometheus · node-exporter',
    memorySource: memBytes == null ? null : memKubelet != null ? 'Prometheus · kubelet' : 'Prometheus · node-exporter'
  };
};

app.get('/api/costs/status', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const [costService, prometheus] = await Promise.all([
      resolveCostService(req.query),
      detectPrometheusService({ force: req.query.refresh === '1' }).catch((error) => ({
        installed: false,
        error: String(error.stderr || error.message || 'Unable to inspect Prometheus Services').trim().slice(0, 300)
      }))
    ]);
    const openCostDataSource = await inspectOpenCostDataSource(costService);
    const expectedPrometheusEndpoint = prometheus.installed
      ? `${prometheus.service}.${prometheus.namespace}.svc.cluster.local:${prometheus.port}`.toLowerCase()
      : '';
    const currentPrometheusEndpoint = String(openCostDataSource?.prometheusEndpoint || '').toLowerCase();
    const openCostUsesPrometheus = Boolean(costService.provider === 'opencost'
      && !openCostDataSource?.collectorDataSourceEnabled
      && expectedPrometheusEndpoint
      && currentPrometheusEndpoint.includes(expectedPrometheusEndpoint));
    res.json({ ...costService, prometheus, openCostDataSource, openCostUsesPrometheus });
  } catch (error) {
    const detail = String(error.stderr || error.message || 'Unable to inspect Kubernetes Services').trim().slice(0, 500);
    res.status(500).json({ installed: false, error: detail });
  }
});

app.get('/api/costs/allocation', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const window = COST_WINDOWS.has(req.query.window) ? req.query.window : '7d';
    const aggregate = COST_AGGREGATES.has(req.query.aggregate) ? req.query.aggregate : 'namespace';
    const service = await resolveCostService(req.query);
    if (!service.installed) return res.status(503).json({ error: 'OpenCost or Kubecost was not detected in this cluster.' });

    const cacheKey = getCacheKey('cost-allocation', {
      context: currentContext || '', provider: service.provider, namespace: service.namespace,
      service: service.service, port: service.port, window, aggregate,
      includeIdle: service.provider === 'opencost'
    });
    const cached = getCache(cacheKey);
    if (cached) {
      res.set('X-Cache', 'HIT');
      return res.json(cached);
    }

    // Break the window into buckets and sum them (normalizeCostAllocation already
    // accumulates). Without a step the provider treats a multi-day window as one
    // contiguous block and returns EMPTY ($0) when it lacks that many continuous
    // days of data. Crucially we DON'T ask for idle here: computing idle for each
    // bucket is very expensive and would hang the request — idle is fetched
    // separately, best-effort, below.
    const step = (window === '24h' || window === 'today') ? '1h' : '1d';
    const breakdownParams = new URLSearchParams({ window, aggregate, accumulate: 'false', step }).toString();
    const { stdout, transport } = await fetchCostApi(service, `/${service.apiPath}?${breakdownParams}`);
    const payload = JSON.parse(stdout);
    if (Number(payload?.code) >= 400) throw new Error(payload.status || payload.message || `Cost API returned ${payload.code}`);
    const normalized = normalizeCostAllocation(payload);

    // Idle cost — best-effort and non-blocking. Idle-per-bucket is slow, so we ask
    // via the service proxy only (no port-forward fallback) with a short timeout;
    // if it doesn't come back quickly the page still renders with allocated cost.
    let idleCost = 0;
    let idleIncluded = false;
    if (service.provider === 'opencost') {
      try {
        const idleQuery = new URLSearchParams({ window, aggregate: 'cluster', accumulate: 'false', step, includeIdle: 'true' }).toString();
        const { stdout: idleOut } = await fetchCostApi(service, `/${service.apiPath}?${idleQuery}`, { proxyOnly: true, timeout: 3500 });
        const idlePayload = JSON.parse(idleOut);
        const sets = Array.isArray(idlePayload?.data) ? idlePayload.data : (idlePayload?.data ? [idlePayload.data] : []);
        for (const set of sets) {
          const allocs = set?.allocations && typeof set.allocations === 'object' ? set.allocations : set;
          for (const [name, a] of Object.entries(allocs || {})) {
            if (a && typeof a === 'object' && /^__idle__/.test(name)) idleCost += costNumber(a.totalCost);
          }
        }
        idleIncluded = idleCost > 0;
      } catch { /* idle unavailable — allocation still renders */ }
    }

    const result = {
      ...normalized,
      totalCost: normalized.totalCost + (idleIncluded ? idleCost : 0),
      idleIncluded,
      idleCost,
      idleCostUnavailable: null,
      provider: service.provider,
      source: { namespace: service.namespace, service: service.service },
      window,
      aggregate,
      transport
    };
    setCache(cacheKey, result, 30_000);
    res.set('X-Cache', 'MISS');
    res.json(result);
  } catch (error) {
    const detail = String(error.stderr || error.message || 'Cost allocation request failed').trim().slice(0, 700);
    res.status(502).json({ error: detail });
  }
});

// Cost over time — one point per step (daily, or hourly for a 24h window) for the
// trend chart. Same service/provider resolution as /allocation, but accumulate=false
// so each time bucket stays separate. Total per bucket includes the idle bucket.
app.get('/api/costs/timeseries', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const window = COST_WINDOWS.has(req.query.window) ? req.query.window : '7d';
    const step = (window === '24h' || window === 'today') ? '1h' : '1d';
    const service = await resolveCostService(req.query);
    if (!service.installed) return res.status(503).json({ error: 'OpenCost or Kubecost was not detected in this cluster.' });

    const cacheKey = getCacheKey('cost-timeseries', {
      context: currentContext || '', provider: service.provider, namespace: service.namespace,
      service: service.service, port: service.port, window, step
    });
    const cached = getCache(cacheKey);
    if (cached) {
      res.set('X-Cache', 'HIT');
      return res.json(cached);
    }

    // Break the cost down per namespace so the chart can stack it; idle/unallocated
    // is filtered out in normalizeCostSeries (it's shown separately as a KPI).
    const queryParams = { window, aggregate: 'namespace', accumulate: 'false', step };
    const query = new URLSearchParams(queryParams).toString();
    const { stdout, transport } = await fetchCostApi(service, `/${service.apiPath}?${query}`);
    const payload = JSON.parse(stdout);
    if (Number(payload?.code) >= 400) throw new Error(payload.status || payload.message || `Cost API returned ${payload.code}`);
    const normalized = normalizeCostSeries(payload);
    const result = { ...normalized, provider: service.provider, window, step, transport };
    setCache(cacheKey, result, 30_000);
    res.set('X-Cache', 'MISS');
    res.json(result);
  } catch (error) {
    const detail = String(error.stderr || error.message || 'Cost timeseries request failed').trim().slice(0, 700);
    res.status(502).json({ error: detail });
  }
});

const summarizePodMetrics = (item) => {
  let cpuMilli = 0;
  let memBytes = 0;
  const containers = (item.containers || []).map(c => {
    const cm = parseCpuMilli(c.usage?.cpu);
    const mb = parseMemBytes(c.usage?.memory);
    cpuMilli += cm;
    memBytes += mb;
    return { name: c.name, cpuMilli: +cm.toFixed(1), memBytes: mb };
  });
  return {
    cpuMilli: +cpuMilli.toFixed(1),
    memBytes,
    containers,
    timestamp: item.timestamp,
    window: item.window
  };
};

// Metrics for all pods (optionally scoped to a namespace) — keyed by "namespace/name"
app.get('/api/metrics/pods/:namespace?', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const { namespace } = req.params;
    const cacheKey = getCacheKey('metrics-pods', { namespace: namespace || 'all' });

    const cachedData = getCache(cacheKey);
    if (cachedData) {
      res.set('X-Cache', 'HIT');
      return res.json(cachedData);
    }

    const result = await runSingleFlight(cacheKey, async () => {
      const cached = getCache(cacheKey);
      if (cached) return cached;

      let data;
      try {
        data = await fetchMetricsObject('pods', namespace && namespace !== 'all' ? namespace : undefined);
      } catch {
        const unavailable = { metrics: {}, available: false };
        setCache(cacheKey, unavailable, 3000);
        return unavailable;
      }

      const metrics = {};
      (data.items || []).forEach(item => {
        const key = `${item.metadata.namespace}/${item.metadata.name}`;
        metrics[key] = summarizePodMetrics(item);
      });

      const snapshot = { metrics, available: true };
      setCache(cacheKey, snapshot, 8000);
      return snapshot;
    });
    res.set('X-Cache', 'MISS');
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message, metrics: {} });
  }
});

// Metrics for a single pod (used for live polling in the detail drawer)
app.get('/api/metrics/pod/:namespace/:pod', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const { namespace, pod } = req.params;
    const cacheKey = getCacheKey('metric-response-pod', { context: currentContext || '', namespace, pod });
    const snapshot = await getMetricResponse(cacheKey, async () => {
      const metricSources = await raceMetricsSources({
        prometheusPromise: getPrometheusPodUsage(namespace, pod),
        loadMetricsApi: async () => summarizePodMetrics(await fetchMetricsObject('pods', namespace, pod)),
        isPrometheusComplete: (metrics) => Boolean(metrics?.hasCpu && metrics?.hasMemory),
        isMetricsApiUsable: (metrics) => metrics?.cpuMilli != null || metrics?.memBytes != null
      });
      const prometheusMetrics = metricSources.prometheus;
      const metricsApi = metricSources.metricsApi;
      const promByContainer = new Map((prometheusMetrics?.containers || []).map((container) => [container.name, container]));
      const apiByContainer = new Map((metricsApi?.containers || []).map((container) => [container.name, container]));
      const names = new Set([...promByContainer.keys(), ...apiByContainer.keys()]);
      const usedMetricsApi = { cpu: false, memory: false };
      const containers = [...names].map((name) => {
        const prom = promByContainer.get(name);
        const api = apiByContainer.get(name);
        const cpuMilli = prom?.cpuMilli ?? api?.cpuMilli ?? null;
        const memBytes = prom?.memBytes ?? api?.memBytes ?? null;
        if (prom?.cpuMilli == null && api?.cpuMilli != null) usedMetricsApi.cpu = true;
        if (prom?.memBytes == null && api?.memBytes != null) usedMetricsApi.memory = true;
        return { name, cpuMilli, memBytes };
      });
      const cpuMilli = containers.some((container) => container.cpuMilli != null)
        ? containers.reduce((sum, container) => sum + (container.cpuMilli || 0), 0)
        : null;
      const memBytes = containers.some((container) => container.memBytes != null)
        ? containers.reduce((sum, container) => sum + (container.memBytes || 0), 0)
        : null;
      const sources = new Set();
      if (prometheusMetrics?.hasCpu || prometheusMetrics?.hasMemory) sources.add('Prometheus');
      if (usedMetricsApi.cpu || usedMetricsApi.memory || (!prometheusMetrics && metricsApi)) sources.add('Metrics API');

      return {
        available: cpuMilli != null && memBytes != null,
        cpuMilli,
        memBytes,
        containers,
        source: [...sources].join(' + ') || null,
        timestamp: metricsApi?.timestamp || new Date().toISOString(),
        window: prometheusMetrics?.hasCpu || prometheusMetrics?.hasMemory ? '5m' : metricsApi?.window || null
      };
    });
    res.set('X-Metrics-Cache', snapshot.state);
    res.json(snapshot.data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

const parseResourceMemoryBytes = (quantity) => {
  if (quantity == null || quantity === '') return 0;
  const match = String(quantity).trim().match(/^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)(Ei|Pi|Ti|Gi|Mi|Ki|E|P|T|G|M|K|m)?$/);
  if (!match) return Number(quantity) || 0;
  const multipliers = {
    Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, Pi: 1024 ** 5, Ei: 1024 ** 6,
    K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18, m: 1e-3
  };
  return Number(match[1]) * (multipliers[match[2]] || 1);
};

const effectivePodResource = (pod, field, resource, parse) => {
  const spec = pod.spec || {};
  const overhead = parse(spec.overhead?.[resource]);
  const podLevel = spec.resources?.[field]?.[resource];
  if (podLevel != null) return parse(podLevel) + overhead;

  const regularContainers = spec.containers || [];
  const initContainers = spec.initContainers || [];
  const regularTotal = regularContainers.reduce((sum, container) => sum + parse(container.resources?.[field]?.[resource]), 0);
  let restartableInitTotal = 0;
  let initPeak = 0;
  for (const container of initContainers) {
    const amount = parse(container.resources?.[field]?.[resource]);
    initPeak = Math.max(initPeak, restartableInitTotal + amount);
    if (container.restartPolicy === 'Always') restartableInitTotal += amount;
  }
  return Math.max(regularTotal + restartableInitTotal, initPeak) + overhead;
};

const summarizeNodePodResources = (pods) => {
  const scheduled = (pods || []).filter((pod) => !['Succeeded', 'Failed'].includes(pod.status?.phase));
  return {
    scheduledPods: scheduled.length,
    cpuRequestsMilli: scheduled.reduce((sum, pod) => sum + effectivePodResource(pod, 'requests', 'cpu', parseCpuMilli), 0),
    cpuLimitsMilli: scheduled.reduce((sum, pod) => sum + effectivePodResource(pod, 'limits', 'cpu', parseCpuMilli), 0),
    memRequestsBytes: scheduled.reduce((sum, pod) => sum + effectivePodResource(pod, 'requests', 'memory', parseResourceMemoryBytes), 0),
    memLimitsBytes: scheduled.reduce((sum, pod) => sum + effectivePodResource(pod, 'limits', 'memory', parseResourceMemoryBytes), 0)
  };
};

const listAllClusterPods = async (coreApi) => {
  const items = [];
  let continuation = '';
  do {
    const page = await coreApi.listPodForAllNamespaces({
      limit: 5000,
      ...(continuation ? { _continue: continuation } : {})
    });
    items.push(...(page.items || []));
    continuation = page.metadata?._continue || '';
  } while (continuation);
  return items;
};

const clusterPodsInFlight = new Map();
const listClusterPodsInFlight = (coreApi) => {
  const context = getActiveContext();
  const cacheKey = getCacheKey('cluster-pods-list', {});
  const cached = getCache(cacheKey);
  if (cached) return Promise.resolve(cached);

  const existing = clusterPodsInFlight.get(context);
  if (existing) return existing;

  const pending = listAllClusterPods(coreApi).then((items) => {
    // The key captures the selected context before the request starts, so a
    // context switch cannot make these Pods visible under the new context.
    setCache(cacheKey, items, 10_000);
    return items;
  }).finally(() => {
    if (clusterPodsInFlight.get(context) === pending) clusterPodsInFlight.delete(context);
  });
  clusterPodsInFlight.set(context, pending);
  return pending;
};

const getClusterResourceUsage = async () => {
  const cacheKey = getCacheKey('cluster-resource-usage', { context: currentContext || '' });
  const cached = getCache(cacheKey);
  if (cached) return cached;

  const empty = {
    source: null,
    cpuSource: null,
    memorySource: null,
    cpuMilli: null,
    memBytes: null,
    cpuRequestsMilli: null,
    cpuLimitsMilli: null,
    memRequestsBytes: null,
    memLimitsBytes: null
  };
  const coreApi = kubeConfig.makeApiClient(k8s.CoreV1Api);
  const [podResult, prometheusResult] = await Promise.allSettled([
    listClusterPodsInFlight(coreApi),
    getPrometheusClusterUsage()
  ]);
  const pods = podResult.status === 'fulfilled' ? podResult.value : null;
  const prometheus = prometheusResult.status === 'fulfilled' ? prometheusResult.value : null;
  const allocated = pods
    ? summarizeNodePodResources(pods.filter((pod) => Boolean(pod.spec?.nodeName)))
    : null;

  let metricsApi = null;
  if (prometheus?.cpuMilli == null || prometheus?.memBytes == null) {
    try {
      const metrics = await fetchMetricsObject('nodes');
      metricsApi = (metrics.items || []).reduce((total, node) => ({
        cpuMilli: total.cpuMilli + parseCpuMilli(node.usage?.cpu),
        memBytes: total.memBytes + parseMemBytes(node.usage?.memory)
      }), { cpuMilli: 0, memBytes: 0 });
    } catch { /* Prometheus may still have one or both cluster metrics */ }
  }

  const cpuMilli = prometheus?.cpuMilli ?? metricsApi?.cpuMilli ?? null;
  const memBytes = prometheus?.memBytes ?? metricsApi?.memBytes ?? null;
  const cpuSource = prometheus?.cpuMilli != null ? prometheus.cpuSource : metricsApi ? 'Metrics API' : null;
  const memorySource = prometheus?.memBytes != null ? prometheus.memorySource : metricsApi ? 'Metrics API' : null;
  const sources = [...new Set([cpuSource, memorySource].filter(Boolean).map((source) => (
    source.startsWith('Prometheus') ? 'Prometheus' : source
  )))];
  const result = {
    ...empty,
    source: sources.join(' + ') || null,
    cpuSource,
    memorySource,
    cpuMilli: cpuMilli == null ? null : +cpuMilli.toFixed(1),
    memBytes,
    ...(allocated || {})
  };
  setCache(cacheKey, result, 10_000);
  return result;
};

// Live metrics + capacity for a single node (for node detail graphs)
app.get('/api/metrics/node/:name', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });
    const { name } = req.params;
    const cacheKey = getCacheKey('metric-response-node', { context: currentContext || '', name });
    const snapshot = await getMetricResponse(cacheKey, async () => {
      const coreApi = kubeConfig.makeApiClient(k8s.CoreV1Api);
      const allocationCacheKey = getCacheKey('node-resource-allocation', { context: currentContext || '', name });
      const cachedAllocation = getCache(allocationCacheKey);
      const nodePromise = coreApi.readNode({ name });
      const allocationPromise = cachedAllocation
        ? Promise.resolve(cachedAllocation)
        : runSingleFlight(allocationCacheKey, async () => {
          const podList = await coreApi.listPodForAllNamespaces({ fieldSelector: `spec.nodeName=${name}`, limit: 5000 });
          const allocation = summarizeNodePodResources(podList.items);
          setCache(allocationCacheKey, allocation, 30_000);
          return allocation;
        }).catch(() => null);
      const metricSourcesPromise = raceMetricsSources({
        prometheusPromise: nodePromise.then((node) => getPrometheusNodeUsage(node, name)),
        loadMetricsApi: async () => {
          const metrics = await fetchMetricsObject('nodes', undefined, name);
          return {
            cpuMilli: parseCpuMilli(metrics.usage?.cpu),
            memBytes: parseMemBytes(metrics.usage?.memory)
          };
        },
        isPrometheusComplete: (metrics) => metrics?.cpuMilli != null && metrics?.memBytes != null,
        isMetricsApiUsable: (metrics) => metrics?.cpuMilli != null || metrics?.memBytes != null
      });
      const [node, metricSources, loadedAllocation] = await Promise.all([
        nodePromise, metricSourcesPromise, allocationPromise
      ]);
      const capacity = node.status?.capacity || {};
      const allocatable = node.status?.allocatable || {};
      const allocated = cachedAllocation || loadedAllocation || getCache(allocationCacheKey);
      const prometheusUsage = metricSources.prometheus;
      const metricsApiUsage = metricSources.metricsApi;

      const cpuMilli = prometheusUsage?.cpuMilli ?? metricsApiUsage?.cpuMilli ?? null;
      const memBytes = prometheusUsage?.memBytes ?? metricsApiUsage?.memBytes ?? null;
      const cpuSource = prometheusUsage?.cpuMilli != null ? prometheusUsage.cpuSource : metricsApiUsage?.cpuMilli != null ? 'Metrics API' : null;
      const memorySource = prometheusUsage?.memBytes != null ? prometheusUsage.memorySource : metricsApiUsage?.memBytes != null ? 'Metrics API' : null;
      const sources = new Set([cpuSource, memorySource].filter(Boolean).map((source) => source.startsWith('Prometheus') ? 'Prometheus' : source));
      return {
        available: cpuMilli != null && memBytes != null,
        source: [...sources].join(' + ') || null,
        cpuSource,
        memorySource,
        cpuMilli: cpuMilli == null ? null : +cpuMilli.toFixed(1),
        memBytes,
        cpuCapacityMilli: parseCpuMilli(capacity.cpu),
        memCapacityBytes: parseResourceMemoryBytes(capacity.memory),
        cpuAllocatableMilli: parseCpuMilli(allocatable.cpu),
        memAllocatableBytes: parseResourceMemoryBytes(allocatable.memory),
        ...(allocated || {
          scheduledPods: null, cpuRequestsMilli: null, cpuLimitsMilli: null,
          memRequestsBytes: null, memLimitsBytes: null
        })
      };
    });
    res.set('X-Metrics-Cache', snapshot.state);
    res.json(snapshot.data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/topology/:namespace', async (req, res) => {
  try {
    if (!kubeConfig) return res.status(400).json({ error: 'No kubeconfig loaded' });

    const { namespace } = req.params;
    const cacheKey = getCacheKey('topology', { namespace });

    const cachedData = getCache(cacheKey);
    if (cachedData) {
      res.set('X-Cache', 'HIT');
      return res.json(cachedData);
    }

    // Namespaced resources across workloads / network / storage / config / rbac.
    // async execFile (no shell) so a big fetch never blocks the event loop.
    let data;
    try {
      const { stdout } = await execFileAsync('kubectl', kctl(
        'get',
        'deployments,replicasets,statefulsets,daemonsets,jobs,cronjobs,pods,' +
        'services,ingresses,networkpolicies,configmaps,secrets,serviceaccounts,' +
        'persistentvolumeclaims,roles,rolebindings',
        '-n', namespace, '-o', 'json'
      ), { encoding: 'utf-8', maxBuffer: 100 * 1024 * 1024, timeout: 25000 });
      data = JSON.parse(stdout);
    } catch (err) {
      return res.status(500).json({ error: `Failed to build topology: ${(err.stderr || err.message).trim()}`, nodes: [], edges: [] });
    }

    const items = data.items || [];
    const byKind = {};
    for (const it of items) {
      if (it.kind) (byKind[it.kind] = byKind[it.kind] || []).push(it);
    }
    const get = (k) => byKind[k] || [];

    const CATEGORY = {
      Deployment: 'workload', ReplicaSet: 'workload', StatefulSet: 'workload',
      DaemonSet: 'workload', Job: 'workload', CronJob: 'workload', Pod: 'workload',
      Service: 'network', Ingress: 'network', NetworkPolicy: 'network',
      PersistentVolumeClaim: 'storage', PersistentVolume: 'storage', StorageClass: 'storage',
      ConfigMap: 'config', Secret: 'config',
      ServiceAccount: 'rbac', Role: 'rbac', ClusterRole: 'rbac', RoleBinding: 'rbac'
    };

    const workloadStatus = (item) => {
      const s = item.status || {};
      const spec = item.spec || {};
      const kind = item.kind;
      if (kind === 'Pod') return s.phase || 'Unknown';
      if (kind === 'PersistentVolumeClaim' || kind === 'PersistentVolume') return s.phase || 'Unknown';
      if (['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet', 'Job'].includes(kind)) {
        const desired = spec.replicas != null ? spec.replicas
          : (s.desiredNumberScheduled != null ? s.desiredNumberScheduled : null);
        const ready = s.readyReplicas != null ? s.readyReplicas
          : (s.numberReady != null ? s.numberReady : (s.succeeded != null ? s.succeeded : 0));
        if (desired == null) return 'Ready';
        return ready >= desired && desired > 0 ? 'Ready' : (ready === 0 && desired === 0 ? 'Ready' : 'Pending');
      }
      return 'Active';
    };

    const idFor = (kind, name) => `${kind}/${name}`;
    const nodes = [];
    const nodeIndex = new Map();
    const edges = [];
    const rawByKind = new Map(items.map(it => [idFor(it.kind, it.metadata?.name), it]));

    const addNode = (kind, name, extra = {}) => {
      if (!kind || !name) return null;
      const id = idFor(kind, name);
      if (!nodeIndex.has(id)) {
        const item = rawByKind.get(id);
        const node = {
          id, kind, name,
          category: CATEGORY[kind] || 'workload',
          ...extra,
          status: item ? workloadStatus(item) : (extra.status || 'Active')
        };
        nodeIndex.set(id, node);
        nodes.push(node);
      }
      return id;
    };
    const addEdge = (source, target, type) => {
      if (source && target) edges.push({ source, target, type });
    };

    // ---- workloads + pods (always shown) ----
    const WORKLOAD_KINDS = ['Deployment', 'ReplicaSet', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob', 'Pod'];
    for (const kind of WORKLOAD_KINDS) {
      for (const item of get(kind)) {
        const id = addNode(kind, item.metadata.name);
        for (const owner of item.metadata?.ownerReferences || []) {
          addEdge(idFor(owner.kind, owner.name), id, 'owns');
        }
      }
    }

    const pods = get('Pod');

    // ---- network: services, ingresses, network policies ----
    for (const svc of get('Service')) {
      const svcId = addNode('Service', svc.metadata.name);
      const selector = svc.spec?.selector;
      if (selector && Object.keys(selector).length) {
        for (const pod of pods) {
          const labels = pod.metadata?.labels || {};
          if (Object.entries(selector).every(([k, v]) => labels[k] === v)) {
            addEdge(idFor('Pod', pod.metadata.name), svcId, 'service');
          }
        }
      }
    }
    for (const ing of get('Ingress')) {
      const ingId = addNode('Ingress', ing.metadata.name);
      const spec = ing.spec || {};
      const svcNames = new Set();
      if (spec.defaultBackend?.service?.name) svcNames.add(spec.defaultBackend.service.name);
      (spec.rules || []).forEach(r => (r.http?.paths || []).forEach(p => {
        if (p.backend?.service?.name) svcNames.add(p.backend.service.name);
      }));
      svcNames.forEach(n => addEdge(idFor('Service', n), ingId, 'network'));
    }
    for (const np of get('NetworkPolicy')) {
      const npId = addNode('NetworkPolicy', np.metadata.name);
      const sel = np.spec?.podSelector?.matchLabels || {};
      for (const pod of pods) {
        const labels = pod.metadata?.labels || {};
        if (Object.entries(sel).every(([k, v]) => labels[k] === v)) {
          addEdge(idFor('Pod', pod.metadata.name), npId, 'network');
        }
      }
    }

    // ---- storage: pvc -> pv / storageclass, pod -> pvc ----
    const pvcNames = new Set();
    const scNames = new Set();
    const pvNames = new Set();
    for (const pvc of get('PersistentVolumeClaim')) {
      const pvcId = addNode('PersistentVolumeClaim', pvc.metadata.name);
      pvcNames.add(pvc.metadata.name);
      if (pvc.spec?.volumeName) { pvNames.add(pvc.spec.volumeName); }
      if (pvc.spec?.storageClassName) {
        scNames.add(pvc.spec.storageClassName);
        addEdge(pvcId, addNode('StorageClass', pvc.spec.storageClassName), 'storage');
      }
    }

    // ---- config + rbac + storage refs discovered from pod specs ----
    const cmSet = new Set(), secretSet = new Set(), saSet = new Set();
    const podRefs = (pod) => {
      const spec = pod.spec || {};
      const containers = [...(spec.containers || []), ...(spec.initContainers || [])];
      (spec.volumes || []).forEach(v => {
        if (v.configMap?.name) cmSet.add(v.configMap.name);
        if (v.secret?.secretName) secretSet.add(v.secret.secretName);
        if (v.persistentVolumeClaim?.claimName) pvcNames.add(v.persistentVolumeClaim.claimName);
        (v.projected?.sources || []).forEach(s => {
          if (s.configMap?.name) cmSet.add(s.configMap.name);
          if (s.secret?.name) secretSet.add(s.secret.name);
        });
      });
      containers.forEach(c => {
        (c.envFrom || []).forEach(ef => {
          if (ef.configMapRef?.name) cmSet.add(ef.configMapRef.name);
          if (ef.secretRef?.name) secretSet.add(ef.secretRef.name);
        });
        (c.env || []).forEach(e => {
          if (e.valueFrom?.configMapKeyRef?.name) cmSet.add(e.valueFrom.configMapKeyRef.name);
          if (e.valueFrom?.secretKeyRef?.name) secretSet.add(e.valueFrom.secretKeyRef.name);
        });
      });
      (spec.imagePullSecrets || []).forEach(s => { if (s.name) secretSet.add(s.name); });
      return spec.serviceAccountName || spec.serviceAccount || null;
    };

    for (const pod of pods) {
      const podId = idFor('Pod', pod.metadata.name);
      const beforeCm = new Set(cmSet), beforeSec = new Set(secretSet);
      const sa = podRefs(pod);
      // edges: pod -> each newly-referenced cm/secret it introduced
      for (const name of pod.spec?.volumes?.map(v => v.persistentVolumeClaim?.claimName).filter(Boolean) || []) {
        addEdge(podId, idFor('PersistentVolumeClaim', name), 'storage');
      }
      // re-derive this pod's own references for precise edges
      const spec = pod.spec || {};
      const containers = [...(spec.containers || []), ...(spec.initContainers || [])];
      const myCm = new Set(), mySec = new Set();
      (spec.volumes || []).forEach(v => {
        if (v.configMap?.name) myCm.add(v.configMap.name);
        if (v.secret?.secretName) mySec.add(v.secret.secretName);
        (v.projected?.sources || []).forEach(s => {
          if (s.configMap?.name) myCm.add(s.configMap.name);
          if (s.secret?.name) mySec.add(s.secret.name);
        });
      });
      containers.forEach(c => {
        (c.envFrom || []).forEach(ef => {
          if (ef.configMapRef?.name) myCm.add(ef.configMapRef.name);
          if (ef.secretRef?.name) mySec.add(ef.secretRef.name);
        });
        (c.env || []).forEach(e => {
          if (e.valueFrom?.configMapKeyRef?.name) myCm.add(e.valueFrom.configMapKeyRef.name);
          if (e.valueFrom?.secretKeyRef?.name) mySec.add(e.valueFrom.secretKeyRef.name);
        });
      });
      (spec.imagePullSecrets || []).forEach(s => { if (s.name) mySec.add(s.name); });
      myCm.forEach(n => addEdge(podId, addNode('ConfigMap', n), 'config'));
      mySec.forEach(n => addEdge(podId, addNode('Secret', n), 'config'));
      if (sa) { saSet.add(sa); addEdge(podId, addNode('ServiceAccount', sa), 'rbac'); }
    }

    // rbac chain: serviceaccount -> rolebinding -> role
    for (const rb of get('RoleBinding')) {
      const subjects = rb.subjects || [];
      const linkedSAs = subjects.filter(s => s.kind === 'ServiceAccount' && saSet.has(s.name));
      if (!linkedSAs.length) continue;
      const rbId = addNode('RoleBinding', rb.metadata.name);
      linkedSAs.forEach(s => addEdge(idFor('ServiceAccount', s.name), rbId, 'rbac'));
      const ref = rb.roleRef;
      if (ref?.name) addEdge(rbId, addNode(ref.kind || 'Role', ref.name), 'rbac');
    }

    // ---- cluster-scoped storage (PVs + StorageClasses) bound to this namespace ----
    if (pvNames.size || scNames.size) {
      try {
        const { stdout } = await execFileAsync('kubectl', kctl('get', 'pv,storageclass', '-o', 'json'),
          { encoding: 'utf-8', maxBuffer: 40 * 1024 * 1024, timeout: 15000 });
        const cluster = JSON.parse(stdout).items || [];
        for (const it of cluster) {
          if (it.kind === 'PersistentVolume' && pvNames.has(it.metadata.name)) {
            rawByKind.set(idFor('PersistentVolume', it.metadata.name), it);
            const pvId = addNode('PersistentVolume', it.metadata.name);
            // pvc -> pv
            const claim = it.spec?.claimRef;
            if (claim && claim.namespace === namespace) {
              addEdge(idFor('PersistentVolumeClaim', claim.name), pvId, 'storage');
            }
            if (it.spec?.storageClassName) {
              addEdge(pvId, addNode('StorageClass', it.spec.storageClassName), 'storage');
            }
          }
          if (it.kind === 'StorageClass' && scNames.has(it.metadata.name)) {
            rawByKind.set(idFor('StorageClass', it.metadata.name), it);
            // ensure node exists (status Active) if referenced
            addNode('StorageClass', it.metadata.name);
          }
        }
      } catch { /* cluster-scoped fetch optional; skip on RBAC failure */ }
    }

    // keep only edges whose endpoints exist as nodes; dedupe
    const seen = new Set();
    const validEdges = edges.filter(e => {
      if (!nodeIndex.has(e.source) || !nodeIndex.has(e.target)) return false;
      const key = `${e.source}|${e.target}|${e.type}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    const result = { nodes, edges: validEdges };
    setCache(cacheKey, result, CACHE_TTL.resources);
    res.set('X-Cache', 'MISS');
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message, nodes: [], edges: [] });
  }
});

// Derive a simple status for a single container from its containerStatus.
// running -> 'running', waiting(bad reason)/terminated(non-zero) -> 'failed',
// waiting(other) -> 'pending', missing status -> 'unknown'
function containerState(cs) {
  if (!cs || !cs.state) return 'unknown';
  if (cs.state.running) return 'running';
  if (cs.state.terminated) {
    return cs.state.terminated.exitCode === 0 ? 'running' : 'failed';
  }
  if (cs.state.waiting) {
    const reason = cs.state.waiting.reason || '';
    const bad = /CrashLoopBackOff|Error|ImagePull|InvalidImageName|CreateContainer|RunContainer|CreateContainerConfigError/i.test(reason);
    return bad ? 'failed' : 'pending';
  }
  return 'unknown';
}

function formatResource(item, kind) {
  const resolvedKind = kind || item.kind;
  const out = {
    name: item.metadata.name,
    namespace: item.metadata.namespace,
    kind: resolvedKind,
    createdAt: item.metadata.creationTimestamp,
    status: getResourceStatus(item, resolvedKind)
  };
  if (resolvedKind === 'Pod') {
    out.node = item.spec?.nodeName || null;
    out.containerNames = (item.spec?.containers || []).map(c => c.name);
    const cs = item.status?.containerStatuses || [];
    const byName = {};
    cs.forEach(c => { byName[c.name] = c; });
    out.containerStates = (item.spec?.containers || []).map(c => ({
      name: c.name,
      status: containerState(byName[c.name])
    }));
    out.containers = out.containerNames.length || cs.length;
    out.restarts = cs.reduce((s, c) => s + (c.restartCount || 0), 0);
  }
  if (resolvedKind === 'ConfigMap') {
    out.dataKeys = Object.keys(item.data || {}).length + Object.keys(item.binaryData || {}).length;
  }
  if (resolvedKind === 'Secret') {
    out.secretType = item.type || 'Opaque';
    out.dataKeys = Object.keys(item.data || {}).length;
  }
  if (resolvedKind === 'ServiceAccount') {
    out.saSecrets = (item.secrets || []).length;
  }
  if (resolvedKind === 'NetworkPolicy') {
    out.policyTypes = (item.spec?.policyTypes || []).join(', ') || '-';
  }
  if (resolvedKind === 'Ingress') {
    out.ingressClass = item.spec?.ingressClassName || '-';
    out.hosts = (item.spec?.rules || []).map(r => r.host).filter(Boolean).join(', ') || '-';
  }
  if (resolvedKind === 'PersistentVolumeClaim') {
    out.capacity = item.status?.capacity?.storage || item.spec?.resources?.requests?.storage || '-';
    out.storageClass = item.spec?.storageClassName || '-';
    out.volume = item.spec?.volumeName || '-';
    out.accessModes = (item.spec?.accessModes || []).join(',') || '-';
  }
  if (resolvedKind === 'PersistentVolume') {
    out.capacity = item.spec?.capacity?.storage || '-';
    out.storageClass = item.spec?.storageClassName || '-';
    out.reclaimPolicy = item.spec?.persistentVolumeReclaimPolicy || '-';
    out.claim = item.spec?.claimRef ? `${item.spec.claimRef.namespace}/${item.spec.claimRef.name}` : '-';
    out.accessModes = (item.spec?.accessModes || []).join(',') || '-';
  }
  if (resolvedKind === 'StorageClass') {
    out.provisioner = item.provisioner || '-';
    out.reclaimPolicy = item.reclaimPolicy || 'Delete';
    out.bindingMode = item.volumeBindingMode || 'Immediate';
  }
  return out;
}

// `kind` is passed explicitly because list items from the client library
// don't carry a per-item `kind` field.
function getResourceStatus(item, kind) {
  const status = item.status || {};
  if (kind === 'Pod') {
    return status.phase || 'Unknown';
  }
  if (['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet', 'ReplicationController'].includes(kind)) {
    const ready = status.readyReplicas != null ? status.readyReplicas
      : (status.numberReady != null ? status.numberReady : 0);
    const desired = status.replicas != null ? status.replicas
      : (status.desiredNumberScheduled != null ? status.desiredNumberScheduled : item.spec?.replicas || 0);
    return `${ready}/${desired}`;
  }
  if (kind === 'Job') {
    return `${status.succeeded || 0}/${item.spec?.completions ?? 1}`;
  }
  if (kind === 'CronJob') {
    if (item.spec?.suspend) return 'Suspended';
    return (status.active || []).length ? `${status.active.length} active` : 'Active';
  }
  if (kind === 'Service') {
    return item.spec?.type || 'Unknown';
  }
  if (kind === 'PersistentVolume' || kind === 'PersistentVolumeClaim') {
    return status.phase || 'Unknown';
  }
  if (kind === 'StorageClass') {
    return '';
  }
  return 'Unknown';
}

// ------------------------------------------------------------------
// MCP endpoint (Streamable HTTP). Any MCP-compatible AI agent can connect to
// /mcp to drive the cluster this app is attached to. Stateful: an initialize
// request mints a session id; later requests reuse the same server via the
// Mcp-Session-Id header.
// ------------------------------------------------------------------
const mcpTransports = {}; // sessionId -> transport

app.post('/mcp', async (req, res) => {
  try {
    const sid = req.headers['mcp-session-id'];
    let transport;
    if (sid && mcpTransports[sid]) {
      transport = mcpTransports[sid];
    } else if (!sid && isInitializeRequest(req.body)) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => { mcpTransports[id] = transport; },
      });
      transport.onclose = () => { if (transport.sessionId) delete mcpTransports[transport.sessionId]; };
      const mcp = createMcpServer({ version: getAppVersion(), allowWrite: mcpAllowWrite, allowSecrets: mcpAllowSecrets, apiToken: getMcpToken(), baseURL: `http://127.0.0.1:${PORT}` });
      await mcp.connect(transport);
    } else {
      return res.status(400).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Bad Request: no valid session id (send an initialize request first)' }, id: null });
    }
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: error.message }, id: null });
    }
  }
});

// GET (server→client notification stream) and DELETE (end session) reuse the session.
const mcpSession = async (req, res) => {
  const sid = req.headers['mcp-session-id'];
  if (!sid || !mcpTransports[sid]) return res.status(400).send('Invalid or missing Mcp-Session-Id');
  await mcpTransports[sid].handleRequest(req, res);
};
app.get('/mcp', mcpSession);
app.delete('/mcp', mcpSession);

// SPA fallback: serve index.html for non-API routes (production build)
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api') || req.path.startsWith('/ws')) return next();
  const indexFile = path.join(CLIENT_DIST, 'index.html');
  if (fs.existsSync(indexFile)) return res.sendFile(indexFile);
  next();
});

// ============================================================
// AI assistant (read-only, agentic, streams over SSE)
// ============================================================
registerAssistant(app, {
  k8s,
  getKubeConfig: () => kubeConfig,
  getCurrentContext: () => currentContext,
  helmReleases: async () => latestHelmReleases(await listHelmReleaseSecrets()),
});

// ============================================================
// Interactive shell over WebSocket (real TTY via k8s exec)
// ============================================================
const server = http.createServer(app);
// WebSocket handshakes are NOT subject to CORS, so a malicious page could open
// /ws/exec directly and get a shell in a pod. Reject cross-origin upgrades with
// the same rule the REST guard uses (browsers always send Origin on WS
// handshakes; non-browser clients that omit it are allowed).
const wss = new WebSocketServer({
  server,
  path: '/ws/exec',
  // Same checks as the HTTP API: allowed Origin and Host, plus the UI token
  // (MCP clients never get interactive shells).
  verifyClient: (info) => isAllowedOrigin(info.origin, info.req.headers.host)
    && hostAllowed(info.req.headers.host, EXTRA_HOSTS)
    && scopeFor(presentedToken(info.req.headers, info.req.url), tokens()) === 'ui',
});

wss.on('connection', async (browserWs, req) => {
  // Demo mode: a scripted pseudo-terminal instead of a real pod exec.
  if (demo.isDemo(currentContext)) {
    const durl = new URL(req.url, 'http://localhost');
    demo.shellSession(browserWs, {
      agent: durl.searchParams.get('agent'),
      namespace: durl.searchParams.get('namespace'),
      pod: durl.searchParams.get('pod'),
      node: durl.searchParams.get('node'),
      container: durl.searchParams.get('container'),
    });
    return;
  }

  if (!kubeConfig) {
    browserWs.close(1011, 'No kubeconfig loaded');
    return;
  }

  const url = new URL(req.url, 'http://localhost');
  const send = (data) => { if (browserWs.readyState === 1) browserWs.send(data); };
  if (!pty) {
    send('\r\n\x1b[31mTerminal is unavailable on this server (node-pty failed to load).\x1b[0m\r\n');
    browserWs.close();
    return;
  }

  const agentId = url.searchParams.get('agent');
  let term, cleanup = () => {};
  let nodeDebugSession = false;
  let nodeDebugOutput = '';
  let nodeDebugPodName = null;
  let nodeDebugCleanupRequested = false;
  let nodeDebugCleanupStarted = false;

  if (agentId) {
    // ---- AI agent terminal: a login shell with the app's current cluster
    // context pinned via a temp kubeconfig, then launch the chosen agent CLI. ----
    const info = AI_AGENTS.find((a) => a.id === agentId);
    // Built-in agents, or the user's "Custom" command from Preferences. The
    // WebSocket only accepts the UI token, so this comes from the app's own UI.
    const command = info ? info.command : (url.searchParams.get('command') || '').replace(/[^a-zA-Z0-9_./\s-]/g, '').trim();
    if (!command) { send('\r\n\x1b[31mUnknown AI agent.\x1b[0m\r\n'); browserWs.close(); return; }

    let kubeconfigPath = getKubeConfigPath();
    try {
      const tmp = path.join(os.tmpdir(), `km-agent-${randomUUID()}.yaml`);
      fs.writeFileSync(tmp, kubeConfig.exportConfig(), { mode: 0o600 });
      kubeconfigPath = tmp;
      cleanup = () => { try { fs.unlinkSync(tmp); } catch { /* ignore */ } };
    } catch { /* fall back to the default kubeconfig path */ }

    // The optional seed prompt is built from cluster text (events, conditions),
    // so it must never be typed into the shell: control characters such as
    // Ctrl-C would be interpreted by the terminal and could run what follows.
    // Hand it over in an environment variable and type only a fixed command
    // line that references it.
    const prompt = sanitizeText(url.searchParams.get('prompt') || '');
    const shell = process.env.SHELL || '/bin/bash';
    try {
      term = pty.spawn(shell, ['-l'], { name: 'xterm-256color', cols: 80, rows: 24, cwd: process.env.HOME || '/', env: { ...process.env, KUBECONFIG: kubeconfigPath, KUBE_CONTEXT: currentContext || '', ...(prompt ? { K8SIGHT_AGENT_PROMPT: prompt } : {}) } });
    } catch (err) {
      send(`\r\n\x1b[31mFailed to start terminal: ${err.message}\x1b[0m\r\n`);
      browserWs.close();
      return;
    }
    // Once the shell is ready, launch the agent (with an optional seed prompt).
    const launch = prompt ? `${command} "$K8SIGHT_AGENT_PROMPT"\r` : `${command}\r`;
    setTimeout(() => { try { term.write(launch); } catch { /* ignore */ } }, 700);
  } else {
    const nodeName = url.searchParams.get('node');
    const kubectlBin = resolveBinSync('kubectl');
    if (nodeName) {
      if (!isValidNodeName(nodeName)) { browserWs.close(1008, 'Invalid node name'); return; }
      // `kubectl debug node` creates a temporary privileged debug pod with the
      // host root mounted at /host. Keep the generated name from its output so
      // the pod can be deleted when the browser session ends.
      nodeDebugSession = true;
      const args = kctl(
        'debug', `node/${nodeName}`, '-n', 'default', '-it',
        '--image=ubuntu:24.04', '--profile=sysadmin', '--', 'chroot', '/host', '/bin/sh'
      );
      try {
        term = pty.spawn(kubectlBin, args, { name: 'xterm-256color', cols: 80, rows: 24, cwd: process.env.HOME || '/', env: process.env });
      } catch (err) {
        const hint = kubectlBin === 'kubectl'
          ? ' (kubectl was not found; install it or add it to PATH)'
          : '';
        send(`\r\n\x1b[31mFailed to start node shell: ${err.message}${hint}\x1b[0m\r\n`);
        browserWs.close();
        return;
      }
      cleanup = () => {
        nodeDebugCleanupRequested = true;
        if (!nodeDebugPodName || nodeDebugCleanupStarted) return;
        nodeDebugCleanupStarted = true;
        const deleter = spawn(kubectlBin, kctl('delete', 'pod', nodeDebugPodName, '-n', 'default', '--ignore-not-found=true', '--wait=false'), { stdio: 'ignore' });
        deleter.on('error', () => {});
      };
    } else {
      // ---- pod exec: bridge to `kubectl exec -it` in a real PTY (robust against
      // exec-credential auth plugins that break client-node's WebSocket exec). ----
      const namespace = url.searchParams.get('namespace');
      const pod = url.searchParams.get('pod');
      const container = url.searchParams.get('container') || undefined;
      if (!namespace || !pod) { browserWs.close(1008, 'Missing namespace or pod'); return; }
      const args = kctl('exec', '-it', '-n', namespace, ...(container ? ['-c', container] : []), pod, '--', 'sh', '-c', 'exec $(command -v bash || command -v sh || echo /bin/sh)');
      try {
        term = pty.spawn(kubectlBin, args, { name: 'xterm-256color', cols: 80, rows: 24, cwd: process.env.HOME || '/', env: process.env });
      } catch (err) {
        const hint = kubectlBin === 'kubectl'
          ? ' (kubectl was not found; install it or add it to PATH)'
          : '';
        send(`\r\n\x1b[31mFailed to start shell: ${err.message}${hint}\x1b[0m\r\n`);
        browserWs.close();
        return;
      }
    }
  }

  term.onData((data) => {
    if (nodeDebugSession && !nodeDebugPodName) {
      nodeDebugOutput = (nodeDebugOutput + data).slice(-2000).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
      const match = nodeDebugOutput.match(/Creating debugging pod\s+([a-z0-9](?:[-a-z0-9.]*[a-z0-9])?)\s+with container\b/i);
      if (match && isValidNodeName(match[1])) {
        nodeDebugPodName = match[1];
        if (nodeDebugCleanupRequested) cleanup();
      }
    }
    send(data);
  });
  term.onExit(({ exitCode }) => {
    if (browserWs.readyState === 1 && exitCode) send(`\r\n\x1b[90m[process exited with code ${exitCode}]\x1b[0m\r\n`);
    try { browserWs.close(); } catch (e) {}
  });

  browserWs.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (e) { return; }
    if (msg.type === 'data') {
      try { term.write(msg.data); } catch (e) {}
    } else if (msg.type === 'resize' && msg.cols && msg.rows) {
      try { term.resize(msg.cols, msg.rows); } catch (e) {}
    }
  });

  browserWs.on('close', () => {
    try { term.kill(); } catch (e) {}
    cleanup();
  });
});

let handledFatal = false;
const handleServerError = (err) => {
  if (handledFatal) return;
  handledFatal = true;
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use — another instance of the app (or a process using this port) is already running. Stop it and try again.`);
  } else {
    console.error(`Server error: ${err.message}`);
  }
  process.exit(1);
};
// The WebSocketServer (created with { server }) re-emits the HTTP server's
// listen errors on itself, so guard both to avoid an unhandled 'error' throw.
server.on('error', handleServerError);
wss.on('error', handleServerError);

// Bind to loopback by default so the API/exec surface is not reachable from
// other hosts on the LAN. Set HOST=0.0.0.0 to expose it (the Docker image does
// this so its published port works); prefer `-p 127.0.0.1:8080:3001` there.
const HOST = process.env.HOST || '127.0.0.1';
// Tighten permissions on credential files written by older versions.
try { const fixed = hardenAppFiles(); if (fixed.length) console.log(`Restricted permissions on ${fixed.length} k8sight file(s) to owner-only.`); } catch { /* best-effort */ }
server.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' ? 'localhost' : HOST;
  console.log(`Server running on http://${shown}:${PORT}${HOST === '0.0.0.0' ? ' (bound 0.0.0.0)' : ''}`);
  // Browser / Docker use: the UI needs the per-launch token. The desktop app
  // supplies its own token and hands it to the window directly, so skip this.
  if (!UI_TOKEN_FROM_ENV) console.log(`Open k8sight: http://${shown}:${PORT}/?token=${UI_TOKEN}`);
});
