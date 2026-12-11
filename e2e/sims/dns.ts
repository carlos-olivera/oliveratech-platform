import { createSocket } from 'node:dgram';

/**
 * Minimal authoritative DNS simulator (UDP). It is the only resolver of the sandbox (resolv.conf is
 * bind-mounted in every container), so it also observes every name the platform tries to resolve.
 *  - sandbox service names → fixed IPs of the internal network;
 *  - customer domains `<label>.ejemplo-e2e.test` → NS/MX/TXT records by label convention
 *    (`nodns-…` NXDOMAIN, `xfer-…` MX of an existing tenant, anything else a normal new domain; a domain the
 *    runner marked with `suiteMxDomains` answers the suite MX too: a customer of ours whose DNS steps are done);
 *  - everything else → REFUSED, logged as an unknown-name query (canary).
 */
/**
 * Every sandbox service shares ONE network namespace that has no interface but loopback (see compose.yaml);
 * each service binds its own loopback address and the names below map to it.
 */
export const IPS = {
  sims: '127.0.0.20',
  edge: '127.0.0.21',
  postgres: '127.0.0.22',
  platform: '127.0.0.23',
  ops: '127.0.0.24',
  llmGateway: '127.0.0.25',
  mcpGate: '127.0.0.26',
} as const;
/** Source address of the proxy's tunnel hop to the reseller vhost (how the simulator tells "via proxy"). */
export const TUNNEL_SOURCE = '127.0.0.30';

const TYPE = { A: 1, NS: 2, CNAME: 5, SOA: 6, MX: 15, TXT: 16, AAAA: 28, ANY: 255 } as const;
const TYPE_NAME: Record<number, string> = Object.fromEntries(Object.entries(TYPE).map(([k, v]) => [v, k]));

export const CUSTOMER_ZONE = 'ejemplo-e2e.test';
/** MX host of an "existing tenant" (DNS data only: nothing ever connects to it). */
export const EXISTING_TENANT_MX = 'aspmx.l.google.com';
/** Domains sold by the platform whose MX now points to the suite (POST /control/dns/suite-mx). */
export const suiteMxDomains = new Set<string>();

export interface DnsLogEntry {
  ts: string;
  name: string;
  type: string;
  rcode: 'NOERROR' | 'NXDOMAIN' | 'REFUSED';
  answers: number;
  unknown: boolean;
}

type Rr = { type: number; data: Buffer };

function encodeName(name: string): Buffer {
  const parts = name.replace(/\.$/, '').split('.').filter(Boolean);
  const bufs = parts.map((p) => Buffer.concat([Buffer.from([p.length]), Buffer.from(p, 'ascii')]));
  return Buffer.concat([...bufs, Buffer.from([0])]);
}

function readName(buf: Buffer, offset: number): { name: string; next: number } {
  const labels: string[] = [];
  let o = offset;
  for (let guard = 0; guard < 128; guard++) {
    const len = buf[o];
    if (len === undefined) throw new Error('truncated');
    if (len === 0) return { name: labels.join('.'), next: o + 1 };
    if ((len & 0xc0) === 0xc0) throw new Error('compression in question');
    labels.push(buf.subarray(o + 1, o + 1 + len).toString('ascii'));
    o += 1 + len;
  }
  throw new Error('name too long');
}

const a = (ip: string): Rr => ({ type: TYPE.A, data: Buffer.from(ip.split('.').map(Number)) });
const ns = (host: string): Rr => ({ type: TYPE.NS, data: encodeName(host) });
const mx = (pref: number, host: string): Rr => {
  const p = Buffer.alloc(2);
  p.writeUInt16BE(pref);
  return { type: TYPE.MX, data: Buffer.concat([p, encodeName(host)]) };
};
const txt = (s: string): Rr => ({
  type: TYPE.TXT,
  data: Buffer.concat([Buffer.from([s.length]), Buffer.from(s)]),
});

/** Answer set for a name, or null = NXDOMAIN inside our zones, or undefined = not ours (REFUSED). */
export function recordsFor(name: string): Rr[] | null | undefined {
  const n = name.toLowerCase().replace(/\.$/, '');
  const fixed: Record<string, string> = {
    'api.sandbox.test': IPS.edge,
    'cuenta.sandbox.test': IPS.edge,
    'origin.sandbox.test': IPS.platform,
    'ops.sandbox.test': IPS.ops,
    'llm-gateway.sandbox.test': IPS.llmGateway,
    'mcp-gate.sandbox.test': IPS.mcpGate,
    'postgres.railway.internal': IPS.postgres,
    'netns.sandbox.test': '127.0.0.1',
  };
  if (fixed[n]) return [a(fixed[n])];
  if (n.endsWith('.sandbox.test') || n === 'sandbox.test') return [a(IPS.sims)];
  if (n === CUSTOMER_ZONE) return [ns(`ns1.${CUSTOMER_ZONE}`)];
  if (n.endsWith(`.${CUSTOMER_ZONE}`)) {
    const labels = n.slice(0, -CUSTOMER_ZONE.length - 1).split('.');
    if (labels.length !== 1) return null;
    const label = labels[0] as string;
    if (label.startsWith('nodns-')) return null;
    if (label.startsWith('xfer-') || suiteMxDomains.has(n))
      return [
        ns(`ns1.${CUSTOMER_ZONE}`),
        mx(1, EXISTING_TENANT_MX),
        txt('v=spf1 include:_spf.google.com ~all'),
      ];
    return [ns(`ns1.${CUSTOMER_ZONE}`), mx(10, `mx1.${n}`), txt('v=spf1 -all')];
  }
  return undefined;
}

export function answer(query: Buffer, log: (e: DnsLogEntry) => void): Buffer | null {
  if (query.length < 12) return null;
  const id = query.readUInt16BE(0);
  const flags = query.readUInt16BE(2);
  const qd = query.readUInt16BE(4);
  if (qd < 1) return null;
  const q = readName(query, 12);
  const qtype = query.readUInt16BE(q.next);
  const question = query.subarray(12, q.next + 4);
  const records = recordsFor(q.name);
  let rcode: DnsLogEntry['rcode'] = 'NOERROR';
  let answers: Rr[] = [];
  if (records === undefined) rcode = 'REFUSED';
  else if (records === null) rcode = 'NXDOMAIN';
  else answers = records.filter((r) => qtype === TYPE.ANY || r.type === qtype);
  log({
    ts: new Date().toISOString(),
    name: q.name.toLowerCase(),
    type: TYPE_NAME[qtype] ?? String(qtype),
    rcode,
    answers: answers.length,
    unknown: records === undefined,
  });
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  const rd = flags & 0x0100;
  const code = rcode === 'NOERROR' ? 0 : rcode === 'NXDOMAIN' ? 3 : 5;
  header.writeUInt16BE(0x8000 | 0x0400 | rd | 0x0080 | code, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(answers.length, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);
  const rrs = answers.map((r) => {
    const meta = Buffer.alloc(10);
    meta.writeUInt16BE(r.type, 0);
    meta.writeUInt16BE(1, 2);
    meta.writeUInt32BE(30, 4);
    meta.writeUInt16BE(r.data.length, 8);
    return Buffer.concat([encodeName(q.name), meta, r.data]);
  });
  return Buffer.concat([header, question, ...rrs]);
}

export function startDns(log: (e: DnsLogEntry) => void, port = 53) {
  const sock = createSocket('udp4');
  sock.on('message', (msg, rinfo) => {
    let res: Buffer | null;
    try {
      res = answer(msg, log);
    } catch {
      res = null;
    }
    if (res) sock.send(res, rinfo.port, rinfo.address);
  });
  sock.bind(port, IPS.sims);
  return sock;
}
