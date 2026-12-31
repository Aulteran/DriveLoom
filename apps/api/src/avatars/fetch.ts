// The only outbound request made for profile pictures. It is deliberately narrow:
// HTTPS GET, no redirects, no cookies or credentials, a hard deadline, a size cap
// enforced while streaming, and every address checked before it is connected to.
// Which hosts may be asked at all is decided by the caller (service.ts).
// Errors never carry the URL: a Gravatar URL identifies a person.
import { request } from 'node:https';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP, type LookupFunction } from 'node:net';

export const MAX_FETCH_BYTES = 2 * 1024 * 1024;
export const FETCH_TIMEOUT_MS = 5000;

/** `privateAllowed` is true only for the identity provider's own origin. */
export type AvatarFetch = (url: string, opts: { privateAllowed: boolean }) => Promise<{ status: number; body: Buffer }>;
export type Resolve = (hostname: string) => Promise<{ address: string; family: number }[]>;

type Kind = 'public' | 'private' | 'forbidden';

function v4Kind(address: string): Kind {
  const [a, b, c] = address.split('.').map(Number) as [number, number, number];
  // "This network", link-local (cloud metadata), multicast, reserved and broadcast, and two metadata addresses outside those.
  if (a === 0 || (a === 169 && b === 254) || a >= 224 || address === '100.100.100.200' || address === '168.63.129.16') return 'forbidden';
  if (a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return 'private';
  if ((a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113) || (a === 192 && b === 88 && c === 99)) return 'private';
  return 'public';
}

/** The eight 16-bit groups of an address `isIP` has already accepted as IPv6. */
function v6Groups(address: string): number[] {
  const tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(address);
  const text = tail ? `${address.slice(0, tail.index)}${((+tail[1]! << 8) | +tail[2]!).toString(16)}:${((+tail[3]! << 8) | +tail[4]!).toString(16)}` : address;
  const [head, rest] = text.split('::') as [string, string?];
  const part = (s: string) => (s ? s.split(':').map((g) => parseInt(g, 16)) : []);
  const h = part(head), r = rest === undefined ? [] : part(rest);
  return rest === undefined ? h : [...h, ...new Array<number>(8 - h.length - r.length).fill(0), ...r];
}

const dotted = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

function v6Kind(address: string): Kind {
  const g = v6Groups(address) as [number, number, number, number, number, number, number, number];
  const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  if (zero(0, 5) && g[5] === 0xffff) return v4Kind(dotted(g[6], g[7])); // IPv4-mapped
  if (zero(0, 7) && g[7] === 1) return 'private'; // loopback
  if (zero(0, 6) || (zero(0, 4) && g[4] === 0xffff && g[5] === 0)) return 'forbidden'; // unspecified, IPv4-compatible and -translated
  if ((g[0] & 0xff00) === 0xff00 || (g[0] & 0xffc0) === 0xfe80) return 'forbidden'; // multicast, link-local
  if ((g[0] === 0xfd00 && g[1] === 0x0ec2 && zero(2, 7) && g[7] === 0x254) || (g[0] === 0xfd20 && g[1] === 0x00ce && zero(2, 7) && g[7] === 0x254)) return 'forbidden'; // cloud metadata
  // NAT64 and 6to4 carry an IPv4 address: never public, and refused outright when what they carry is.
  if (g[0] === 0x64 && g[1] === 0xff9b) return v4Kind(dotted(g[6], g[7])) === 'forbidden' ? 'forbidden' : 'private';
  if (g[0] === 0x2002) return v4Kind(dotted(g[1], g[2])) === 'forbidden' ? 'forbidden' : 'private';
  // Public means global unicast, less the special-purpose blocks inside it.
  if ((g[0] & 0xe000) !== 0x2000) return 'private';
  if ((g[0] === 0x2001 && (g[1] < 0x200 || g[1] === 0x0db8)) || (g[0] === 0x3fff && g[1] < 0x1000)) return 'private';
  return 'public';
}

export function addressAllowed(address: string, privateAllowed: boolean): boolean {
  const family = address.includes('%') ? 0 : isIP(address);
  if (!family) return false;
  const kind = family === 4 ? v4Kind(address) : v6Kind(address);
  return kind === 'public' || (kind === 'private' && privateAllowed);
}

export interface AvatarFetchOptions { resolve?: Resolve; ca?: string | Buffer; timeoutMs?: number; maxBytes?: number }

export function createAvatarFetch(o: AvatarFetchOptions = {}): AvatarFetch {
  const resolve: Resolve = o.resolve ?? ((h) => dnsLookup(h, { all: true }));
  const timeoutMs = o.timeoutMs ?? FETCH_TIMEOUT_MS, maxBytes = o.maxBytes ?? MAX_FETCH_BYTES;
  return (url, { privateAllowed }) => new Promise((done, fail) => {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.username || u.password) throw new Error('only https URLs without credentials are fetched');
    const host = u.hostname.replace(/^\[|\]$/g, '');
    // Node skips `lookup` for address literals, so they are checked here.
    if (isIP(host) && !addressAllowed(host, privateAllowed)) throw new Error('address not allowed');
    // The connection uses exactly the addresses checked here, so a second DNS answer cannot redirect it.
    const lookup: LookupFunction = (hostname, options, cb) => {
      resolve(hostname).then((list) => {
        if (!list.length || !list.every((a) => addressAllowed(a.address, privateAllowed))) return cb(new Error('address not allowed'), '', 4);
        if (options.all) return (cb as unknown as (e: null, l: typeof list) => void)(null, list);
        cb(null, list[0]!.address, list[0]!.family);
      }, (e: Error) => cb(e, '', 4));
    };
    const req = request({
      host, port: u.port || 443, path: `${u.pathname}${u.search}`, method: 'GET', agent: false, lookup, rejectUnauthorized: true,
      headers: { accept: 'image/*', 'user-agent': 'DriveLoom' }, ...(o.ca ? { ca: o.ca } : {}),
    });
    const timer = setTimeout(() => stop(new Error('timed out')), timeoutMs);
    const finish = (result: { status: number; body: Buffer }) => { clearTimeout(timer); done(result); req.destroy(); };
    const stop = (e: Error) => { clearTimeout(timer); fail(e); req.destroy(); };
    req.on('error', stop);
    req.on('response', (res) => {
      const status = res.statusCode ?? 0;
      res.on('error', stop);
      if (status >= 300 && status < 400) return stop(new Error('redirects are not followed'));
      if (status !== 200) return finish({ status, body: Buffer.alloc(0) });
      if (Number(res.headers['content-length']) > maxBytes) return stop(new Error('response too large'));
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > maxBytes) return stop(new Error('response too large'));
        chunks.push(c);
      });
      res.on('end', () => (res.complete ? finish({ status, body: Buffer.concat(chunks) }) : stop(new Error('response cut short'))));
    });
    req.end();
  });
}
