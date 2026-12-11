// E2E sandbox egress guard (layer B). Preloaded with NODE_OPTIONS=--import=<this file> into every Node process
// of the sandbox. Plain ESM, no dependencies. It refuses any outbound connection or name lookup outside the
// sandbox allow list, records each refusal, and fails closed when it is loaded without the sandbox flag or
// with a configuration that could reach a real host. See docs/testing/e2e-sandbox.md §5.2.
//
// Modes (OT_E2E_GUARD_MODE):
//   app  (default) platform, migrate, seed, runner, edge: no UDP, no child processes;
//   sims the simulators: may bind/send UDP on loopback (it IS the DNS server);
//   ops  board CLI wrapper: may spawn child processes (they are Node and load this guard too).
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';

const require = createRequire(import.meta.url);
const net = require('node:net');
const dns = require('node:dns');
const dgram = require('node:dgram');
const http2 = require('node:http2');
const childProcess = require('node:child_process');

const OUT_DIR = '/e2e-out/guard';
const SERVICE =
  (process.env.OT_E2E_SERVICE ?? 'unknown').replace(/[^a-z0-9_-]/gi, '').slice(0, 40) || 'unknown';
const MODE = process.env.OT_E2E_GUARD_MODE ?? 'app';
const PROBE = process.env.OT_E2E_PROBE === '1';

/** Real hosts (and their subdomains) that must never be contacted, checked before the allow list. */
export const DENY_SUFFIXES = [
  'kaialatam.com',
  'httpapi.com',
  'resend.com',
  'resend.app',
  'facebook.com',
  'fbcdn.net',
  'whatsapp.net',
  'elevenlabs.io',
  'posthog.com',
  'openai.com',
  'trycloudflare.com',
  'cloudflare.com',
  'google.com',
  'googleapis.com',
  'railway.app',
  'github.com',
];

function record(api, host, port, reason) {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    service: SERVICE,
    pid: process.pid,
    api,
    host: String(host ?? '').slice(0, 253),
    port: port ?? null,
    reason,
    stack: (new Error().stack ?? '')
      .split('\n')
      .slice(3, 6)
      .map((s) => s.trim()),
  });
  try {
    mkdirSync(OUT_DIR, { recursive: true });
    appendFileSync(`${OUT_DIR}/${PROBE ? 'probe' : 'egress-violations'}.jsonl`, `${line}\n`);
  } catch {
    // The output dir may be missing in a one-off container; stderr still shows it.
  }
  process.stderr.write(`E2E egress guard: refused ${api} ${host}${port ? `:${port}` : ''} (${reason})\n`);
}

function die(reason) {
  record('boot', '', null, reason);
  process.stderr.write(`E2E egress guard: ${reason}\n`);
  process.exit(70);
}

// ------------------------------------------------------------------ configuration (fail closed)
if (process.env.OT_E2E_SANDBOX !== '1') die('loaded without OT_E2E_SANDBOX=1');
if (!['app', 'sims', 'ops'].includes(MODE)) die(`unknown OT_E2E_GUARD_MODE ${MODE}`);
const patterns = (process.env.OT_E2E_ALLOWED_HOSTS ?? '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
if (patterns.length === 0) die('OT_E2E_ALLOWED_HOSTS is empty');
for (const p of patterns) {
  const base = p.startsWith('*.') ? p.slice(2) : p;
  const ok =
    /^[a-z0-9.-]+$/.test(base) &&
    (base === 'sandbox.test' || base.endsWith('.sandbox.test') || base === 'postgres.railway.internal');
  if (!ok) die(`allow-list entry outside the sandbox: ${p}`);
}

const isLoopbackName = (h) => h === 'localhost' || h === 'localhost.localdomain';

export function ipAllowed(ip) {
  const v = ip.toLowerCase().replace(/^::ffff:/, '');
  // The sandbox network namespace has no interface but loopback: every service lives on a 127.x address.
  // Wildcard addresses appear in listen() lookups (and mean "this host" when connected to).
  if (v === '0.0.0.0' || v === '::') return true;
  return v === '::1' || (v.startsWith('127.') && /^[0-9.]+$/.test(v));
}

export function denied(host) {
  const h = host.toLowerCase().replace(/\.$/, '');
  return DENY_SUFFIXES.some((s) => h === s || h.endsWith(`.${s}`));
}

export function nameAllowed(host) {
  const h = String(host).toLowerCase().replace(/\.$/, '');
  if (!h || denied(h)) return false;
  if (isLoopbackName(h)) return true;
  if (net.isIP(h)) return ipAllowed(h);
  return patterns.some((p) => (p.startsWith('*.') ? h.endsWith(p.slice(1)) : h === p));
}

/** Customer-domain eligibility (MX/TXT/NS) of names under the reserved `.test` TLD only. */
const recordQueryAllowed = (name) => {
  const h = String(name).toLowerCase().replace(/\.$/, '');
  return !denied(h) && h.endsWith('.test');
};

// ------------------------------------------------------------------ boot validation of the environment
// The authority stops at list separators too, so every URL of a comma/semicolon-separated value is checked.
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/([^\s/'"?#,;]+)/gi;
// Variables whose value is a regular expression, not a URL (their "host" is a pattern, never connected to).
const PATTERN_VAR = /_PATTERN$/;
for (const [k, v] of Object.entries(process.env)) {
  if (typeof v !== 'string' || k === 'OT_E2E_ALLOWED_HOSTS') continue;
  for (const m of v.matchAll(URL_RE)) {
    const authority = m[1] ?? '';
    const hostPort = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority;
    const v6 = /^\[([0-9a-f:.]+)\](?::\d+)?$/i.exec(hostPort);
    const host = v6 ? v6[1] : hostPort.split(':')[0];
    const isName = !!host && (!!v6 || /^[a-z0-9.-]+$/i.test(host));
    if (!isName && PATTERN_VAR.test(k)) continue;
    // Anything else that is not a plain host name is refused rather than skipped (fail closed).
    if (!isName || !nameAllowed(host)) die(`environment variable ${k} points at a host outside the sandbox`);
  }
}
for (const k of (process.env.OT_E2E_REQUIRED_URL_VARS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)) {
  // Their code default is a real host: unset would mean "talk to production".
  if (!process.env[k]) die(`required variable ${k} is not set (its default is a real host)`);
}

// ------------------------------------------------------------------ runtime interception
const refusal = (host) => {
  const e = new Error(`E2E egress guard: ${host} not allowed`);
  e.code = 'E2E_EGRESS_REFUSED';
  return e;
};

const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  let opts = args[0];
  if (Array.isArray(opts)) opts = opts[0];
  let host;
  let port;
  let path;
  if (opts && typeof opts === 'object') {
    // Node takes the IPC (unix socket) branch only for a non-empty path; anything else is a TCP connect.
    path = typeof opts.path === 'string' && opts.path.length > 0 ? opts.path : undefined;
    host = path === undefined ? (opts.host ?? 'localhost') : undefined;
    port = opts.port;
  } else if (typeof opts === 'string' && opts.length > 0 && Number.isNaN(Number(opts))) {
    path = opts;
  } else {
    port = opts;
    host = typeof args[1] === 'string' ? args[1] : 'localhost';
  }
  if (path === undefined && !nameAllowed(host)) {
    record('net.connect', host, port, denied(String(host)) ? 'deny-list' : 'not-allowed');
    process.nextTick(() => this.destroy(refusal(host)));
    return this;
  }
  return origConnect.apply(this, args);
};

function wrapLookup(orig, api) {
  return function guardedLookup(hostname, options, callback) {
    if (!nameAllowed(hostname)) {
      record(api, hostname, null, 'lookup-refused');
      const cb = typeof options === 'function' ? options : callback;
      const err = Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), {
        code: 'ENOTFOUND',
        hostname,
      });
      if (typeof cb === 'function') process.nextTick(() => cb(err));
      return {};
    }
    return orig.apply(this, arguments);
  };
}
function wrapLookupPromise(orig, api) {
  return function guardedLookupPromise(hostname, ...rest) {
    if (!nameAllowed(hostname)) {
      record(api, hostname, null, 'lookup-refused');
      return Promise.reject(
        Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' }),
      );
    }
    return orig.call(this, hostname, ...rest);
  };
}
const RECORD_TYPES = new Set(['resolveMx', 'resolveTxt', 'resolveNs', 'resolveAny']);
function wrapResolve(orig, api, promise) {
  return function guardedResolve(name, ...rest) {
    const ok = nameAllowed(name) || (RECORD_TYPES.has(api.split('.').pop()) && recordQueryAllowed(name));
    if (!ok) {
      record(api, name, null, 'resolve-refused');
      const err = Object.assign(new Error(`queryA ENOTFOUND ${name}`), { code: 'ENOTFOUND' });
      if (promise) return Promise.reject(err);
      const cb = rest.find((x) => typeof x === 'function');
      if (cb) process.nextTick(() => cb(err));
      return {};
    }
    return orig.call(this, name, ...rest);
  };
}
const RESOLVE_FNS = [
  'resolve',
  'resolve4',
  'resolve6',
  'resolveAny',
  'resolveCaa',
  'resolveCname',
  'resolveMx',
  'resolveNaptr',
  'resolveNs',
  'resolvePtr',
  'resolveSoa',
  'resolveSrv',
  'resolveTxt',
  'reverse',
];
dns.lookup = wrapLookup(dns.lookup, 'dns.lookup');
dns.promises.lookup = wrapLookupPromise(dns.promises.lookup, 'dns.promises.lookup');
for (const fn of RESOLVE_FNS) {
  if (typeof dns[fn] === 'function') dns[fn] = wrapResolve(dns[fn], `dns.${fn}`, false);
  if (typeof dns.promises[fn] === 'function')
    dns.promises[fn] = wrapResolve(dns.promises[fn], `dns.promises.${fn}`, true);
  if (typeof dns.Resolver.prototype[fn] === 'function')
    dns.Resolver.prototype[fn] = wrapResolve(dns.Resolver.prototype[fn], `dns.Resolver.${fn}`, false);
  if (typeof dns.promises.Resolver.prototype[fn] === 'function')
    dns.promises.Resolver.prototype[fn] = wrapResolve(
      dns.promises.Resolver.prototype[fn],
      `dns.promises.Resolver.${fn}`,
      true,
    );
}

http2.connect = function refusedHttp2(authority) {
  record('http2.connect', String(authority), null, 'http2-refused');
  throw refusal(String(authority));
};

if (MODE !== 'sims') {
  for (const m of ['send', 'connect', 'bind']) {
    dgram.Socket.prototype[m] = function refusedUdp() {
      record(`dgram.${m}`, '', null, 'udp-refused');
      throw refusal('udp');
    };
  }
} else {
  // A connected UDP socket sends without an address argument: the peer is checked at connect time.
  const origUdpConnect = dgram.Socket.prototype.connect;
  dgram.Socket.prototype.connect = function sandboxUdpConnect(port, address, ...rest) {
    const peer = typeof address === 'string' ? address : '127.0.0.1';
    if (!isLoopbackName(peer) && !ipAllowed(peer)) {
      record('dgram.connect', peer, port, 'udp-outside-sandbox');
      throw refusal(peer);
    }
    return origUdpConnect.call(this, port, address, ...rest);
  };
  const origSend = dgram.Socket.prototype.send;
  dgram.Socket.prototype.send = function sandboxUdpSend(...args) {
    // send(msg[, offset, length], port[, address][, callback]): the address is the last string argument.
    const address = args.filter((a) => typeof a === 'string').pop();
    if (address && !ipAllowed(address)) {
      record('dgram.send', address, null, 'udp-outside-sandbox');
      return;
    }
    return origSend.apply(this, args);
  };
}

if (MODE !== 'ops') {
  for (const m of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    childProcess[m] = function refusedChild() {
      record(`child_process.${m}`, '', null, 'spawn-refused');
      throw new Error('E2E egress guard: child processes are not allowed in this service');
    };
  }
}

syncBuiltinESMExports();

// ------------------------------------------------------------------ heartbeat (main process only)
// PID 1 is the container's main process (the image CMD runs node directly). Probes, health checks and
// child processes do not write heartbeats, so they never leave stale files or keep a timer alive.
if (process.pid === 1 && !PROBE) {
  const startedAt = new Date().toISOString();
  const beat = () => {
    try {
      mkdirSync(OUT_DIR, { recursive: true });
      writeFileSync(
        `${OUT_DIR}/${SERVICE}.heartbeat.json`,
        JSON.stringify({
          service: SERVICE,
          pid: process.pid,
          node: process.version,
          mode: MODE,
          patched: ['net.Socket.connect', 'dns.*', 'dgram', 'http2.connect', 'child_process'],
          allowHosts: patterns,
          bootValidation: 'ok',
          startedAt,
          lastBeat: new Date().toISOString(),
        }),
      );
    } catch {
      // see record()
    }
  };
  beat();
  setInterval(beat, 10_000).unref();
}
