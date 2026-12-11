// Runs whitelisted platform CLIs (board, rc-sla-check, rc-release, rc-workspace-setup) inside the PLATFORM image with the
// deployment environment, on behalf of the runner (which has no Docker access). Plain HTTP on the internal
// network only, bearer = per-run ops token. Each CLI is a child Node process and loads the egress guard too.
import { spawn } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const TOKEN = process.env.E2E_OPS_TOKEN ?? '';
const ALLOWED = {
  board: new Set([
    'approve-draft',
    'reject-draft',
    'list-drafts',
    'list-tasks',
    'invoice-run',
    'invoice-jobs',
    'accounts-sync',
    'release-order',
    'resolve-task',
  ]),
  'rc-sla-check': null,
  'rc-release': null,
  'rc-workspace-setup': null,
};
const digest = (v) => createHash('sha256').update(v).digest();

createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    if (!TOKEN || !timingSafeEqual(digest(auth), digest(TOKEN))) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200).end('{"ok":true}');
      return;
    }
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      res.writeHead(400).end();
      return;
    }
    const { cli, args = [] } = body ?? {};
    const allow = ALLOWED[cli];
    if (
      allow === undefined ||
      !Array.isArray(args) ||
      (allow && !allow.has(args[0])) ||
      !args.every((a) => typeof a === 'string' && a.length < 200)
    ) {
      res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":"not allowed"}');
      return;
    }
    const child = spawn(process.execPath, [`dist/cli/${cli}.js`, ...args], { cwd: '/app', env: process.env });
    const out = [];
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          code,
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: Buffer.concat(err).toString('utf8').slice(-4000),
        }),
      );
    });
  });
}).listen(8090, '0.0.0.0', () => process.stderr.write('ops listening on 8090\n'));
