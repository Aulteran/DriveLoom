// The outbound profile picture fetch, against a real TLS server on this machine.
// Names are resolved by an injected resolver; nothing here reaches the internet.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { addressAllowed, createAvatarFetch, type AvatarFetchOptions, type Resolve } from '../src/avatars/fetch.ts';
import { imageDimensions } from '../src/avatars/dimensions.ts';
import { jpeg, pngSized, sof, webp, webpChunk } from './helpers/images.ts';
import { selfSigned } from './helpers/tls.ts';

const tls = selfSigned(['idp.test', 'cdn.test'], ['127.0.0.1']);
let server: Server, port = 0;
let hits: IncomingMessage[] = [];
let handler: (q: IncomingMessage, s: ServerResponse) => void = (_q, s) => s.end('ok');

before(async () => {
  server = createServer({ key: tls.key, cert: tls.cert }, (q, s) => { hits.push(q); handler(q, s); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
after(() => { server.close(); server.closeAllConnections(); });

const local: Resolve = async () => [{ address: '127.0.0.1', family: 4 }];
const make = (o: AvatarFetchOptions = {}) => createAvatarFetch({ resolve: local, ca: tls.cert, ...o });
const url = (host = 'idp.test', path = '/p') => `https://${host}:${port}${path}`;
const reset = (h: typeof handler) => { hits = []; handler = h; };
const ISSUER = { privateAllowed: true }, OTHER = { privateAllowed: false };

test('a permitted host is fetched with a plain GET and no credentials', async () => {
  reset((_q, s) => s.end('picture'));
  const r = await make()(url('idp.test', '/a?b=1'), ISSUER);
  assert.equal(r.status, 200);
  assert.equal(r.body.toString(), 'picture');
  const q = hits[0]!;
  assert.deepEqual([q.method, q.url, q.headers.accept, q.headers['user-agent'], q.headers.host], ['GET', '/a?b=1', 'image/*', 'DriveLoom', `idp.test:${port}`]);
  for (const h of ['cookie', 'authorization', 'referer']) assert.equal(q.headers[h], undefined, h);
  assert.equal((await make()(url('127.0.0.1'), ISSUER)).status, 200, 'an issuer given as an address');
});

test('private addresses are refused without a connection unless the host is the issuer', async () => {
  reset((_q, s) => s.end('x'));
  for (const u of [url('cdn.test'), url('127.0.0.1'), url('[::1]'), url('[::ffff:127.0.0.1]'), url('2130706433'), url('0x7f.1')]) {
    await assert.rejects(make()(u, OTHER), /address not allowed/, u);
  }
  for (const address of ['10.0.0.5', '172.20.1.1', '192.168.1.1', '100.101.102.103', '::1', 'fd12:3456::1', '64:ff9b::a00:1', '2002:a00:1::1']) {
    const family = address.includes(':') ? 6 : 4;
    await assert.rejects(make({ resolve: async () => [{ address, family }] })(url('cdn.test'), OTHER), /address not allowed/, address);
  }
  assert.equal(hits.length, 0);
});

test('cloud metadata, link-local and unspecified addresses are refused even for the issuer', async () => {
  reset((_q, s) => s.end('x'));
  for (const u of ['https://169.254.169.254/latest', 'https://[::ffff:169.254.169.254]/', 'https://[fd00:ec2::254]/', 'https://0.0.0.0/', 'https://[fe80::1]/', 'https://[64:ff9b::a9fe:a9fe]/']) {
    await assert.rejects(make()(u, ISSUER), /address not allowed/, u);
  }
  await assert.rejects(make({ resolve: async () => [{ address: '169.254.169.254', family: 4 }] })(url(), ISSUER), /address not allowed/);
  assert.equal(hits.length, 0);
});

test('rebinding: the checked answer is the one connected to, and a mixed answer is refused', async () => {
  reset((_q, s) => s.end('x'));
  let asked = 0;
  const flip: Resolve = async () => [{ address: asked++ === 0 ? '127.0.0.1' : '169.254.169.254', family: 4 }];
  assert.equal((await make({ resolve: flip })(url(), ISSUER)).status, 200);
  assert.equal(asked, 1, 'one lookup per request: nothing is resolved again after the check');
  await assert.rejects(make({ resolve: flip })(url(), ISSUER), /address not allowed/);
  hits = [];
  const mixed: Resolve = async () => [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }];
  await assert.rejects(make({ resolve: mixed })(url('cdn.test'), OTHER), /address not allowed/);
  await assert.rejects(make({ resolve: async () => [] })(url(), ISSUER), /address not allowed/);
  assert.equal(hits.length, 0);
});

test('only https without credentials', async () => {
  reset((_q, s) => s.end('x'));
  await assert.rejects(make()(`http://idp.test:${port}/`, ISSUER), /only https/);
  await assert.rejects(make()(`https://user:pw@idp.test:${port}/`, ISSUER), /only https/);
  assert.equal(hits.length, 0);
});

test('the certificate must be trusted and match the name', async () => {
  reset((_q, s) => s.end('x'));
  await assert.rejects(make()(url('other.test'), ISSUER));
  await assert.rejects(createAvatarFetch({ resolve: local })(url(), ISSUER));
  assert.equal(hits.length, 0);
});

test('redirects are not followed; other statuses are reported without a body', async () => {
  reset((q, s) => { if (q.url === '/p') s.writeHead(302, { location: url('idp.test', '/elsewhere') }).end(); else s.end('followed'); });
  await assert.rejects(make()(url(), ISSUER), /redirect/);
  assert.equal(hits.length, 1);
  for (const status of [404, 500]) {
    reset((_q, s) => s.writeHead(status).end('nope'));
    assert.deepEqual(await make()(url(), ISSUER), { status, body: Buffer.alloc(0) });
  }
});

test('size is capped, declared or streamed, and a cut-off response fails', async () => {
  reset((_q, s) => s.writeHead(200, { 'content-length': 101 }).end(Buffer.alloc(101)));
  await assert.rejects(make({ maxBytes: 100 })(url(), ISSUER), /too large/);
  reset((_q, s) => { s.writeHead(200); s.write(Buffer.alloc(60)); s.write(Buffer.alloc(60)); });
  await assert.rejects(make({ maxBytes: 100 })(url(), ISSUER), /too large/, 'without waiting for the end');
  reset((_q, s) => s.writeHead(200).end(Buffer.alloc(3 * 1024 * 1024)));
  await assert.rejects(make()(url(), ISSUER), /too large/, 'the 2 MiB default');
  reset((_q, s) => { s.writeHead(200, { 'content-length': 50 }); s.write('short', () => s.socket?.destroy()); });
  await assert.rejects(make()(url(), ISSUER));
});

test('one deadline covers a silent server, a trickle and a stuck lookup', async () => {
  reset(() => undefined);
  await assert.rejects(make({ timeoutMs: 200 })(url(), ISSUER), /timed out/);
  reset((_q, s) => { s.writeHead(200); const t = setInterval(() => s.write('.'), 30); s.on('close', () => clearInterval(t)); });
  await assert.rejects(make({ timeoutMs: 200 })(url(), ISSUER), /timed out/);
  await assert.rejects(make({ timeoutMs: 200, resolve: () => new Promise(() => undefined) })(url(), ISSUER), /timed out/);
});

test('address classification', () => {
  for (const a of ['93.184.216.34', '1.1.1.1', '172.32.0.1', '100.63.255.255', '2606:4700::1111', '::ffff:1.1.1.1']) assert.equal(addressAllowed(a, false), true, a);
  for (const a of ['127.0.0.1', '10.1.1.1', '172.16.0.1', '192.168.0.1', '100.64.0.1', '192.0.0.8', '198.18.0.1', '198.19.255.255', '::1', 'fc00::1', 'fdff::1', '64:ff9b::808:808', '64:ff9b:1::a00:1', '2002:808:808::1', '2001::1', '2001:db8::1', '::ffff:10.0.0.1']) {
    assert.equal(addressAllowed(a, false), false, a);
    assert.equal(addressAllowed(a, true), true, `${a} for the issuer`);
  }
  for (const a of ['0.0.0.0', '0.1.2.3', '169.254.0.1', '169.254.169.254', '224.0.0.1', '240.0.0.1', '255.255.255.255', '100.100.100.200', '::', '::7f00:1', 'fe80::1', 'fe80::1%eth0', 'ff02::1', 'fd00:ec2::254', 'fd00:0ec2:0:0:0:0:0:0254', '::ffff:0:7f00:1', '2002:a9fe:a9fe::1', 'example.com', '']) {
    assert.equal(addressAllowed(a, true), false, a);
  }
});

test('dimensions are read from PNG, JPEG and WebP headers', () => {
  const size = (width: number, height: number) => ({ width, height });
  assert.deepEqual(imageDimensions(pngSized(640, 480), 'image/png'), size(640, 480));
  assert.deepEqual(imageDimensions(jpeg(sof(300, 200)), 'image/jpeg'), size(300, 200));
  const vp8 = Buffer.from([0, 0, 0, 0x9d, 0x01, 0x2a, 0, 0, 0, 0]);
  vp8.writeUInt16LE(321, 6); vp8.writeUInt16LE(123, 8);
  assert.deepEqual(imageDimensions(webp(webpChunk('VP8 ', vp8)), 'image/webp'), size(321, 123));
  const vp8l = Buffer.from([0x2f, 0, 0, 0, 0]);
  vp8l.writeUInt32LE((511 - 1) | ((77 - 1) << 14), 1);
  assert.deepEqual(imageDimensions(webp(webpChunk('VP8L', vp8l)), 'image/webp'), size(511, 77));
  const vp8x = Buffer.alloc(10);
  vp8x.writeUIntLE(4000 - 1, 4, 3); vp8x.writeUIntLE(10 - 1, 7, 3);
  assert.deepEqual(imageDimensions(webp(webpChunk('VP8X', vp8x), webpChunk('VP8L', vp8l)), 'image/webp'), size(4000, 77), 'the largest declared');
  assert.equal(imageDimensions(jpeg(), 'image/jpeg'), null);
  assert.equal(imageDimensions(webp(), 'image/webp'), null);
  assert.equal(imageDimensions(pngSized(0, 5), 'image/png'), null);
});
