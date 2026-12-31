// Profile pictures through the application: the choice, who sees it, the fetches
// it causes (and never causes), sign-in capture, refresh and removal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as acct from '../src/auth/accounts.ts';
import * as oidc from '../src/auth/oidc.ts';
import { avatarHostsFromEnv } from '../src/auth/config.ts';
import { AvatarSweeper, avatarsIdle, MAX_CONCURRENT_FETCHES, pictureClaim, sweepAvatars } from '../src/avatars/service.ts';
import type { SessionPrincipal } from '../src/identity.ts';
import { harness, meta, PW, principalFor, type Harness } from './helpers/auth.ts';
import { keyWorld, type KeyWorld } from './helpers/keys.ts';
import { exif, jpeg, png, pngSized, sof } from './helpers/images.ts';
import type { TestUser } from './helpers/index.ts';

const skip = process.env['DATABASE_URL'] ? false : 'DATABASE_URL not set';
const world = (fn: (w: KeyWorld) => Promise<void>) => keyWorld(fn);

const PIC = pngSized(64, 64), PIC2 = pngSized(32, 32);
const versionOf = (b: Buffer) => createHash('sha256').update(b).digest('hex').slice(0, 16);
const ok = (body: Buffer) => async () => ({ status: 200, body });
const boom = async (): Promise<never> => { throw new Error('unreachable'); };
const HOUR = 3_600_000;

const upload = (w: KeyWorld, u: TestUser, data: Buffer, type = 'image/png') => w.call('PUT', '/v1/auth/avatar/image', { as: u, raw: { type, data } });
const choose = (w: KeyWorld, u: TestUser, source: string) => w.cookie(u)('PUT', '/v1/auth/avatar', { source });
const see = (w: KeyWorld, viewer: TestUser, subject: string, query = '') => w.call('GET', `/v1/users/${subject}/avatar${query}`, { as: viewer });
const stored = async (h: Harness, userId: string) => (await h.ctx.db.query('SELECT * FROM user_avatars WHERE user_id = $1', [userId])).rows[0];
const audits = async (h: Harness) => (await h.ctx.db.query("SELECT action, details FROM audit_events WHERE action LIKE 'account.avatar%' ORDER BY id")).rows.map((r) => [r.action, r.details]);
/** A fetch that waits until released. */
function gate(h: Harness, body: Buffer) {
  let release!: () => void, started!: () => void;
  const running = new Promise<void>((r) => { started = r; });
  const held = new Promise<void>((r) => { release = r; });
  h.avatar.respond = async () => { started(); await held; return { status: 200, body }; };
  return { running, release };
}

test('initials by default, and nothing goes out', { skip }, () => world(async (w) => {
  const u = await w.user();
  assert.equal((await see(w, u, u.id)).status, 404);
  assert.equal((await see(w, u, u.id)).json.code, 'avatar_not_found');
  w.h.clock.t += 48 * HOUR;
  assert.equal(await sweepAvatars(w.h.ctx), 0);
  assert.equal(w.h.avatar.calls.length, 0);
}));

test('upload: checked, stripped of metadata, served with private caching and audited', { skip }, () => world(async (w) => {
  const u = await w.user();
  const photo = jpeg(exif(6), sof(100, 80));
  const r = await upload(w, u, photo, 'image/jpeg');
  assert.equal(r.status, 200, r.text);
  const got = await see(w, u, u.id);
  assert.equal(got.status, 200);
  assert.ok(!got.bytes.includes('GPS'), 'EXIF is removed');
  assert.deepEqual(r.json, { source: 'upload', version: versionOf(got.bytes), providerAvailable: false, checkedAt: null });
  assert.equal(got.headers.get('content-type'), 'image/jpeg');
  assert.equal(got.headers.get('cache-control'), 'private, no-cache');
  assert.equal(got.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.equal(got.headers.get('content-disposition'), 'inline');
  assert.equal(got.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await see(w, u, u.id, `?v=${r.json.version}`)).headers.get('cache-control'), 'private, max-age=86400');

  for (const [name, data, status] of [
    ['not an image', Buffer.from('hello'), 422], ['damaged', png().subarray(0, 20), 422], ['too wide', pngSized(2049, 10), 422], ['too tall', pngSized(10, 2049), 422],
    ['no dimensions', jpeg(), 422], ['over 5 MiB', Buffer.concat([PIC, Buffer.alloc(5 * 1024 * 1024)]), 413],
  ] as const) assert.equal((await upload(w, u, data)).status, status, name);
  assert.equal((await upload(w, u, PIC, 'image/gif')).status, 415);
  assert.equal((await upload(w, u, pngSized(2048, 2048))).status, 200);
  assert.deepEqual((await audits(w.h)).map((a) => a[0]), ['account.avatar_uploaded', 'account.avatar_uploaded']);
  assert.equal(w.h.avatar.calls.length, 0);
  assert.equal((await w.call('PUT', '/v1/auth/avatar/image', { as: u, csrf: false, raw: { type: 'image/png', data: PIC } })).status, 403);
}));

test('upload and source changes are rate limited; opting out never is', { skip }, () => world(async (w) => {
  const u = await w.user();
  for (let i = 0; i < 30; i++) assert.equal((await upload(w, u, PIC)).status, 200);
  assert.equal((await upload(w, u, PIC)).status, 429);
  for (let i = 0; i < 10; i++) assert.equal((await choose(w, u, 'gravatar')).status, 200);
  assert.equal((await choose(w, u, 'gravatar')).status, 429);
  for (let i = 0; i < 12; i++) assert.equal((await choose(w, u, 'none')).status, 200);
  assert.equal((await choose(w, u, 'upload')).status, 422);
  assert.equal((await w.cookie(u)('PUT', '/v1/auth/avatar', {})).status, 422);
}));

test('who may see a picture, and everyone else gets one identical 404', { skip }, () => world(async (w) => {
  const me = await w.user('me'), friend = await w.user('friend'), member = await w.user('member'), admin = await w.user('admin', 'admin'),
    stranger = await w.user('stranger'), asked = await w.user('asked'), bare = await w.user('bare');
  const version = (await upload(w, me, PIC)).json.version as string;
  const c = w.cookie(me);
  assert.equal((await c('POST', '/v1/friends', { email: friend.email })).status, 200);
  assert.equal((await w.cookie(friend)('POST', '/v1/friends', { email: me.email })).json.status, 'accepted');
  await c('POST', '/v1/friends', { email: asked.email });
  const v = await c('POST', '/v1/vehicles', { name: 'Car', odometerUnit: 'km', currency: 'EUR' });
  const added = await c('POST', `/v1/vehicles/${v.json.id}/members`, { userId: member.id, role: 'viewer' });
  assert.equal(added.json.avatarVersion, null, 'the member has no picture');

  for (const viewer of [me, friend, member, admin]) assert.equal((await see(w, viewer, me.id)).status, 200, viewer.email);
  const denied = [await see(w, stranger, me.id), await see(w, asked, me.id), await see(w, stranger, bare.id), await see(w, stranger, '018f3b1e-0000-7000-8000-00000000dead'), await see(w, stranger, 'nonsense')];
  for (const r of denied) assert.deepEqual([r.status, r.json], [404, denied[0]!.json]);

  // Lists carry the version under the same rule.
  const friends = (await w.cookie(friend)('GET', '/v1/friends')).json.friends;
  assert.equal(friends[0].avatarVersion, version);
  assert.equal((await w.cookie(asked)('GET', '/v1/friends')).json.incoming[0].avatarVersion, null, 'a pending request shows nothing');
  const members = (await w.cookie(member)('GET', `/v1/vehicles/${v.json.id}/members`)).json.items;
  assert.equal(members.find((m: any) => m.userId === me.id).avatarVersion, version);
  assert.equal(members.find((m: any) => m.userId === member.id).avatarVersion, null);
  const users = (await w.cookie(admin)('GET', '/v1/admin/users')).json.items;
  assert.equal(users.find((x: any) => x.id === me.id).avatarVersion, version);
  assert.equal(users.find((x: any) => x.id === bare.id).avatarVersion, null);
  const mine = (await w.cookie(me)('GET', `/v1/vehicles/${v.json.id}/members`)).json.items;
  assert.equal(mine.find((m: any) => m.userId === me.id).avatarVersion, version);

  // Revoked with the relationship.
  const list = (await c('GET', '/v1/friends')).json;
  assert.equal((await c('DELETE', `/v1/friends/${list.friends[0].id}`)).status, 204);
  assert.equal((await see(w, friend, me.id)).status, 404);
  assert.equal((await c('DELETE', `/v1/vehicles/${v.json.id}/members/${member.id}`)).status, 204);
  assert.equal((await see(w, member, me.id)).status, 404);

  // A disabled account's picture is kept but shown to nobody.
  await w.db.query("UPDATE users SET status = 'disabled' WHERE id = $1", [me.id]);
  assert.equal((await see(w, admin, me.id)).status, 404);
  assert.ok(await stored(w.h, me.id));
}));

test('API keys cannot reach pictures or learn their versions', { skip }, () => world(async (w) => {
  const u = await w.user('me', 'admin');
  await upload(w, u, PIC);
  const v = await w.cookie(u)('POST', '/v1/vehicles', { name: 'Car', odometerUnit: 'km', currency: 'EUR' });
  const key = await w.mint(u, { permissions: { vehicle_info: 'read' }, vehicleMode: 'all_current' });
  const b = w.bearer(key.token);
  for (const [method, path] of [['GET', `/v1/users/${u.id}/avatar`], ['PUT', '/v1/auth/avatar'], ['PUT', '/v1/auth/avatar/image']] as const) {
    const r = await b(method, path, method === 'PUT' ? { source: 'none' } : undefined);
    assert.deepEqual([r.status, r.json.code], [403, 'api_key_not_allowed'], `${method} ${path}`);
  }
  // Every list carrying avatarVersion is session only.
  for (const path of [`/v1/vehicles/${v.json.id}/members`, '/v1/friends', '/v1/admin/users']) assert.equal((await b('GET', path)).status, 403, path);
}));

test('Gravatar: exact address, no match shows initials, failure changes nothing, opting out deletes at once', { skip }, () => world(async (w) => {
  const u = await w.user();
  await w.db.query('UPDATE users SET email = $2 WHERE id = $1', [u.id, 'some.one@example.test']);
  const hash = createHash('sha256').update('some.one@example.test').digest('hex');
  const none = await choose(w, u, 'gravatar');
  assert.deepEqual(w.h.avatar.calls, [{ url: `https://gravatar.com/avatar/${hash}?s=256&d=404&r=g`, privateAllowed: false }]);
  assert.deepEqual(none.json, { source: 'gravatar', version: null, providerAvailable: false, checkedAt: new Date(w.h.clock.t).toISOString() });
  assert.equal((await see(w, u, u.id)).status, 404);

  w.h.avatar.respond = ok(PIC);
  assert.equal((await choose(w, u, 'gravatar')).json.version, versionOf(PIC), 'choosing again refreshes');
  for (const respond of [boom, async () => ({ status: 500, body: PIC }), ok(Buffer.from('<html>')), ok(pngSized(4000, 4000)), ok(Buffer.concat([PIC, Buffer.alloc(3 * 1024 * 1024)]))]) {
    w.h.avatar.respond = respond;
    const r = await choose(w, u, 'gravatar');
    assert.deepEqual([r.status, r.json.code], [502, 'avatar_fetch_failed']);
    assert.equal((await stored(w.h, u.id)).version, versionOf(PIC));
  }

  w.h.avatar.respond = boom;
  const calls = w.h.avatar.calls.length;
  assert.deepEqual((await choose(w, u, 'none')).json, { source: 'none', version: null, providerAvailable: false, checkedAt: null });
  assert.equal(await stored(w.h, u.id), undefined);
  assert.equal(w.h.avatar.calls.length, calls, 'opting out asks nobody');
  assert.equal((await choose(w, u, 'gravatar')).status, 502);
  assert.equal(await stored(w.h, u.id), undefined);
  assert.deepEqual(await audits(w.h), [
    ['account.avatar_source_changed', { from: 'none', to: 'gravatar' }], ['account.avatar_source_changed', { from: 'gravatar', to: 'none' }],
  ]);
}));

test('switching source deletes the previous image, with the outbound service down', { skip }, () => world(async (w) => {
  const u = await w.user();
  w.h.avatar.respond = ok(PIC);
  await choose(w, u, 'gravatar');
  w.h.avatar.respond = boom;
  assert.equal((await upload(w, u, PIC2)).status, 200);
  assert.deepEqual([(await stored(w.h, u.id)).source, (await stored(w.h, u.id)).version], ['upload', versionOf(PIC2)]);
  w.h.avatar.respond = ok(PIC);
  assert.equal((await choose(w, u, 'gravatar')).json.version, versionOf(PIC));
  assert.ok(!(await see(w, u, u.id)).bytes.equals(PIC2));
  assert.deepEqual((await audits(w.h)).at(-1), ['account.avatar_source_changed', { from: 'upload', to: 'gravatar' }]);
}));

test('a fetch in flight holds no lock and cannot undo a later choice', { skip }, () => world(async (w) => {
  const u = await w.user();
  const lockable = async () => {
    const c = await w.db.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE NOWAIT', [u.id]);
      await c.query('SELECT 1 FROM user_avatars WHERE user_id = $1 FOR UPDATE NOWAIT', [u.id]);
      await c.query('ROLLBACK');
    } finally { c.release(); }
  };
  // Opting out while the first opt-in is still being fetched.
  let g = gate(w.h, PIC);
  const first = choose(w, u, 'gravatar');
  await g.running;
  await lockable();
  assert.equal((await choose(w, u, 'none')).status, 200);
  g.release();
  assert.deepEqual([(await first).status, (await first).json.code], [409, 'avatar_changed']);
  assert.equal(await stored(w.h, u.id), undefined);

  // The same for the sweep, against an opt-out and against an upload.
  for (const then of [() => choose(w, u, 'none'), () => upload(w, u, PIC2)]) {
    w.h.avatar.respond = ok(PIC);
    assert.equal((await choose(w, u, 'gravatar')).status, 200);
    w.h.clock.t += 25 * HOUR;
    g = gate(w.h, pngSized(16, 16));
    const sweeping = sweepAvatars(w.h.ctx);
    await g.running;
    await lockable();
    assert.equal((await then()).status, 200);
    g.release();
    await sweeping;
    const row = await stored(w.h, u.id);
    assert.ok(row === undefined || (row.source === 'upload' && row.version === versionOf(PIC2)));
    w.h.clock.t += HOUR;
  }
}));

test('the sweep: due rows only, daily after an answer, six hours after a failure', { skip }, () => world(async (w) => {
  const u = await w.user(), gone = await w.user(), uploader = await w.user();
  w.h.avatar.respond = ok(PIC);
  await choose(w, u, 'gravatar');
  await choose(w, gone, 'gravatar');
  await upload(w, uploader, PIC);
  await w.db.query("UPDATE users SET status = 'disabled' WHERE id = $1", [gone.id]);
  const run = async (hours: number) => { w.h.clock.t += hours * HOUR; w.h.avatar.calls = []; await sweepAvatars(w.h.ctx); return w.h.avatar.calls.length; };
  assert.equal(await run(23), 0);
  w.h.avatar.respond = boom;
  assert.equal(await run(2), 1, 'the active Gravatar user only');
  assert.equal((await stored(w.h, u.id)).version, versionOf(PIC), 'the last good picture stays');
  assert.equal(await run(5), 0, 'backing off');
  w.h.avatar.respond = ok(PIC2);
  assert.equal(await run(2), 1);
  assert.equal((await stored(w.h, u.id)).version, versionOf(PIC2));
  assert.equal(await run(23), 0);
  w.h.avatar.respond = async () => ({ status: 404, body: Buffer.alloc(0) });
  assert.equal(await run(2), 1);
  const row = await stored(w.h, u.id);
  assert.deepEqual([row.source, row.data, row.version], ['gravatar', null, null], 'no picture there any more');
  assert.equal(row.next_check_at.getTime(), w.h.clock.t + 24 * HOUR);
  const sweeper = new AvatarSweeper(w.h.ctx);
  w.h.clock.t += 25 * HOUR;
  w.h.avatar.calls = [];
  sweeper.start(HOUR, 5);
  while (!w.h.avatar.calls.length) await new Promise((r) => setTimeout(r, 5));
  await sweeper.stop();
}));

test('two sweeps never fetch the same row, take 20 at a time, and at most two fetches run at once', { skip }, () => world(async (w) => {
  const users = [];
  for (let i = 0; i < 25; i++) users.push(await w.user());
  for (const u of users) await choose(w, u, 'gravatar');
  w.h.clock.t += 25 * HOUR;
  w.h.avatar.calls = [];
  assert.equal(await sweepAvatars(w.h.ctx), 20, 'a batch');
  w.h.clock.t += 25 * HOUR;
  w.h.avatar.calls = [];
  const [a, b] = await Promise.all([sweepAvatars(w.h.ctx, 100), sweepAvatars(w.h.ctx, 100)]);
  assert.equal(a + b, 25);
  assert.equal(new Set(w.h.avatar.calls.map((c) => c.url)).size, 25);
  assert.equal(w.h.avatar.calls.length, 25);

  let running = 0, most = 0;
  w.h.avatar.respond = async () => {
    most = Math.max(most, ++running);
    await new Promise((r) => setTimeout(r, 30));
    running--;
    return { status: 404, body: Buffer.alloc(0) };
  };
  await Promise.all(users.slice(0, 6).map((u) => choose(w, u, 'gravatar')));
  assert.equal(most, MAX_CONCURRENT_FETCHES);
}));

// ---------- identity provider ----------
const using = async (fn: (h: Harness) => Promise<void>, over: Parameters<typeof harness>[0] = {}, opts: Parameters<typeof harness>[1] = {}) => {
  const h = (await harness(over, opts))!;
  try { await fn(h); await avatarsIdle(); } finally { await h.drop(); }
};
let ips = 0;
async function trip(h: Harness, mode: 'login' | 'link' | 'reauth', principal: SessionPrincipal | null) {
  const from = { ...meta, ip: `192.0.2.${++ips % 250}` };
  const st = await oidc.start(h.ctx, { mode, principal }, from);
  h.oidc.claims = { ...h.oidc.claims, authTime: Math.floor(h.clock.t / 1000) };
  return oidc.callback(h.ctx, { query: new URLSearchParams({ code: 'abc', state: new URL(st.url).searchParams.get('state')! }), binding: st.binding, principal }, from);
}
async function account(h: Harness, email = 'a@example.test') {
  await acct.register(h.ctx, { email, password: PW }, meta);
  const s = await acct.login(h.ctx, { email, password: PW }, meta);
  return { token: s.session.token, userId: s.userId, p: await principalFor(h, s.session.token) };
}
const claim = (h: Harness, picture: string | null | undefined, subject = 'sub-1', issuer = 'https://idp.test') => {
  h.oidc.claims = { issuer, subject, email: `${subject}@idp.example`, emailVerified: true, ...(picture === undefined ? {} : { picture }) };
};
const identities = async (h: Harness, userId: string) => (await h.ctx.db.query('SELECT id, subject, picture_url FROM oidc_identities WHERE user_id = $1 ORDER BY subject', [userId])).rows;
const choosing = async (h: Harness, p: SessionPrincipal, source: 'none' | 'gravatar' | 'provider') => (await import('../src/avatars/service.ts')).chooseAvatar(h.ctx, p, source);
const failure = (code: string) => (e: any) => e.code === code;

test('the claim is stored for linked identities on every kind of sign-in, and only used when chosen', { skip }, () => using(async (h) => {
  const u = await account(h);
  claim(h, 'https://idp.test/one.png');
  await trip(h, 'link', u.p);
  assert.equal((await identities(h, u.userId))[0].picture_url, 'https://idp.test/one.png');
  claim(h, 'https://idp.test/two.png');
  await trip(h, 'reauth', u.p);
  assert.equal((await identities(h, u.userId))[0].picture_url, 'https://idp.test/two.png');
  claim(h, undefined);
  await trip(h, 'login', null);
  assert.equal((await identities(h, u.userId))[0].picture_url, 'https://idp.test/two.png', 'a missing claim keeps the URL');
  claim(h, 'https://idp.test/new.png', 'sub-2');
  const created = await trip(h, 'login', null);
  assert.equal((await identities(h, created.kind === 'login' ? created.signIn.userId : ''))[0].picture_url, 'https://idp.test/new.png');
  assert.equal(h.avatar.calls.length, 0, 'nothing is fetched for someone who has not chosen it');

  // Chosen: fetched from the issuer now, and again at every sign-in.
  h.avatar.respond = ok(PIC);
  const chosen = await choosing(h, u.p, 'provider');
  assert.deepEqual([chosen.source, chosen.version, chosen.providerAvailable], ['provider', versionOf(PIC), true]);
  assert.deepEqual(h.avatar.calls, [{ url: 'https://idp.test/two.png', privateAllowed: true }]);
  claim(h, 'https://idp.test/two.png');
  await trip(h, 'login', null);
  await avatarsIdle();
  assert.equal(h.avatar.calls.length, 2, 'asked again at sign-in');
  h.avatar.respond = ok(PIC2);
  claim(h, 'https://idp.test/three.png');
  await trip(h, 'login', null);
  await avatarsIdle();
  assert.equal((await stored(h, u.userId)).version, versionOf(PIC2));
  // Pocket ID keeps one URL per person: a new picture behind it arrives at the next sign-in, long before the daily check.
  h.avatar.respond = ok(PIC);
  h.clock.t += HOUR;
  await trip(h, 'login', null);
  await avatarsIdle();
  assert.equal((await stored(h, u.userId)).version, versionOf(PIC));
  assert.equal(h.avatar.calls.length, 4);
  assert.ok(!h.avatar.calls.some((c) => c.url.includes('gravatar')));
}));

test('a slow or failing picture fetch leaves sign-in untouched', { skip }, () => using(async (h) => {
  const u = await account(h);
  claim(h, 'https://idp.test/one.png');
  await trip(h, 'link', u.p);
  h.avatar.respond = ok(PIC);
  await choosing(h, u.p, 'provider');
  const g = gate(h, PIC2);
  claim(h, 'https://idp.test/two.png');
  assert.equal((await trip(h, 'login', null)).kind, 'login', 'returns while the fetch is still waiting');
  await g.running;
  g.release();
  await avatarsIdle();
  h.avatar.respond = boom;
  claim(h, 'https://idp.test/three.png');
  assert.equal((await trip(h, 'login', null)).kind, 'login');
  await avatarsIdle();
  const row = await stored(h, u.userId);
  assert.equal(row.version, versionOf(PIC2));
  assert.equal(row.next_check_at.getTime(), h.clock.t + 6 * HOUR);
}));

test('provider URLs: the issuer origin, listed hosts, and never anywhere else', { skip }, () => using(async (h) => {
  const u = await account(h);
  claim(h, 'https://idp.test/a.png');
  await trip(h, 'link', u.p);
  h.avatar.respond = ok(PIC);
  const set = (url: string) => h.ctx.db.query('UPDATE oidc_identities SET picture_url = $2 WHERE user_id = $1', [u.userId, url]);
  for (const url of ['https://elsewhere.test/a.png', 'https://idp.test:8443/a.png', 'http://idp.test/a.png', 'https://u:p@idp.test/a.png', 'https://127.0.0.1/a.png',
    'https://gravatar.com/avatar/x', 'https://secure.gravatar.com/avatar/x', 'https://sub.cdn.test/a.png', 'not a url']) {
    await set(url);
    await assert.rejects(choosing(h, u.p, 'provider'), failure('avatar_fetch_failed'), url);
  }
  assert.equal(h.avatar.calls.length, 0);
  await set('https://cdn.test/a.png');
  await choosing(h, u.p, 'provider');
  assert.deepEqual(h.avatar.calls, [{ url: 'https://cdn.test/a.png', privateAllowed: false }], 'a listed host must be public');
}, { avatarHosts: ['cdn.test', 'gravatar.com', 'secure.gravatar.com'] }));

test('only the provider in force is used', { skip }, () => using(async (h) => {
  await h.ctx.integrations!.saveOidc({ settings: { issuer: 'https://idp.test', clientId: 'x' }, enabled: true, clientSecret: 's', buttonText: undefined });
  const u = await account(h);
  claim(h, 'https://old.test/a.png', 'sub-old', 'https://old.test');
  await h.ctx.db.query("INSERT INTO oidc_identities (id, user_id, issuer, subject, picture_url, picture_seen_at) VALUES (gen_random_uuid(), $1, 'https://old.test', 'sub-old', 'https://old.test/a.png', now())", [u.userId]);
  await assert.rejects(choosing(h, u.p, 'provider'), failure('avatar_unavailable'));
  // A picture fetched while that provider was in force is kept, and its URL is not asked again.
  await h.ctx.db.query("INSERT INTO user_avatars (user_id, source, content_type, data, version, changed_at, next_check_at) VALUES ($1,'provider','image/png',$2,'v',$3,$3)", [u.userId, PIC, h.ctx.now()]);
  assert.equal(await sweepAvatars(h.ctx), 1);
  assert.ok((await stored(h, u.userId)).data.equals(PIC));
  assert.equal(h.avatar.calls.length, 0);
}, {}, { integrations: true }));

test('provider without a picture is unavailable', { skip }, () => using(async (h) => {
  const u = await account(h);
  await assert.rejects(choosing(h, u.p, 'provider'), failure('avatar_unavailable'));
  claim(h, null);
  await trip(h, 'link', u.p);
  await assert.rejects(choosing(h, u.p, 'provider'), failure('avatar_unavailable'));
}));

test('unlinking removes the picture, or falls back to the other identity', { skip }, () => using(async (h) => {
  const u = await account(h);
  claim(h, 'https://idp.test/first.png', 'sub-1');
  await trip(h, 'link', u.p);
  h.clock.t += 1000;
  claim(h, 'https://idp.test/second.png', 'sub-2');
  await trip(h, 'link', u.p);
  h.avatar.respond = ok(PIC);
  await choosing(h, u.p, 'provider');
  assert.equal(h.avatar.calls.at(-1)!.url, 'https://idp.test/second.png', 'the most recently seen');
  const [first, second] = await identities(h, u.userId);
  await oidc.unlink(h.ctx, u.p, second.id);
  let row = await stored(h, u.userId);
  assert.deepEqual([row.source, row.data], ['provider', null]);
  h.avatar.respond = ok(PIC2);
  await sweepAvatars(h.ctx);
  assert.equal(h.avatar.calls.at(-1)!.url, 'https://idp.test/first.png');
  assert.equal((await stored(h, u.userId)).version, versionOf(PIC2));

  // Unlinking while a fetch of that picture is running.
  h.clock.t += 25 * HOUR;
  const g = gate(h, PIC);
  const sweeping = sweepAvatars(h.ctx);
  await g.running;
  const fresh = { ...u.p, authenticatedAt: h.ctx.now() };
  await oidc.unlink(h.ctx, fresh, first.id);
  g.release();
  await sweeping;
  row = await stored(h, u.userId);
  assert.equal(row, undefined);
}));

test('deleting the account deletes the picture', { skip }, () => using(async (h) => {
  await account(h, 'admin@example.test');
  const u = await account(h, 'b@example.test');
  h.avatar.respond = ok(PIC);
  await choosing(h, u.p, 'gravatar');
  await acct.deleteAccount(h.ctx, u.p);
  assert.equal(await stored(h, u.userId), undefined);
}));

test('configuration and claim filtering', () => {
  assert.deepEqual(avatarHostsFromEnv({}), []);
  assert.deepEqual(avatarHostsFromEnv({ DRIVELOOM_AVATAR_HOSTS: ' CDN.example.com , img.example.org,' }), ['cdn.example.com', 'img.example.org']);
  for (const bad of ['https://cdn.example.com', '*.example.com', 'cdn.example.com:8443', 'a b']) assert.throws(() => avatarHostsFromEnv({ DRIVELOOM_AVATAR_HOSTS: bad }), /DRIVELOOM_AVATAR_HOSTS/, bad);
  assert.equal(pictureClaim('https://idp.test/a'), 'https://idp.test/a');
  for (const bad of [undefined, 7, 'http://idp.test/a', 'data:image/png;base64,x', `https://${'a'.repeat(2048)}`]) assert.equal(pictureClaim(bad), null);
});
