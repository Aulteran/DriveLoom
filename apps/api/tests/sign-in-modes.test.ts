// Passwordless sign-in modes: enforcement, the mode switch, re-authentication,
// resets and the races between them, against real PostgreSQL.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { HttpProblem } from '../src/http/problem.ts';
import { createApp } from '../src/http/app.ts';
import { authRoutes } from '../src/auth/routes.ts';
import { adminRoutes } from '../src/admin/routes.ts';
import { configFromEnv } from '../src/auth/config.ts';
import * as acct from '../src/auth/accounts.ts';
import * as pk from '../src/auth/passkeys.ts';
import * as oidc from '../src/auth/oidc.ts';
import * as modes from '../src/auth/sign-in-mode.ts';
import { dummyHash } from '../src/auth/crypto.ts';
import type { Id } from '../src/types.ts';
import { ORIGIN } from './helpers/index.ts';
import { SoftAuthenticator } from './helpers/webauthn.ts';
import { currentTotp, harness, meta, nextTotp, PW, principalFor, signUp, type Harness } from './helpers/auth.ts';
import { keyWorld } from './helpers/keys.ts';

const skip = process.env['DATABASE_URL'] ? false : 'DATABASE_URL not set';
const rp = { origin: ORIGIN, rpId: 'driveloom.test' };
const PASSWORDLESS = ['passkey', 'oidc', 'passkey_or_oidc'] as const;

async function code(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e) { if (e instanceof HttpProblem) return `${e.status} ${e.code}`; throw e; }
  return 'ok';
}
async function using(over: Parameters<typeof harness>[0], fn: (h: Harness) => Promise<void>, opts: Parameters<typeof harness>[1] = {}) {
  const h = (await harness(over, opts))!;
  try { await fn(h); } finally { await h.drop(); }
}
const rows = async (h: Harness, sql: string, params: unknown[] = []) => (await h.ctx.db.query(sql, params)).rows;
const audits = async (h: Harness, action: string) => (await rows(h, 'SELECT details FROM audit_events WHERE action = $1 ORDER BY id', [action])).map((r) => r.details);
const modeOf = async (h: Harness, userId: Id) => (await rows(h, 'SELECT sign_in_mode FROM users WHERE id = $1', [userId]))[0].sign_in_mode as string;
const hasPassword = async (h: Harness, userId: Id) => (await rows(h, 'SELECT 1 FROM password_credentials WHERE user_id = $1', [userId])).length === 1;
const methodOf = async (h: Harness, sessionId: Id) => (await rows(h, 'SELECT auth_method FROM sessions WHERE id = $1', [sessionId]))[0].auth_method as string | null;
const live = async (h: Harness, userId: Id) => (await rows(h, 'SELECT id, auth_method, state FROM sessions WHERE user_id = $1 AND revoked_at IS NULL ORDER BY id', [userId]));
const setMode = (h: Harness, userId: Id, mode: string) => h.ctx.db.query('UPDATE users SET sign_in_mode = $2 WHERE id = $1', [userId, mode]);

// ---------- building blocks ----------
let n = 0;
/** A signed-in account with a password. */
async function person(h: Harness, email = `u${++n}@example.test`) {
  const ip = `203.0.113.${(++n % 250) + 1}`;
  await acct.register(h.ctx, { email, password: PW }, { ...meta, ip });
  const s = await acct.login(h.ctx, { email, password: PW }, { ...meta, ip });
  return { email, ip, token: s.session.token, userId: s.userId, p: await principalFor(h, s.session.token) };
}
type Person = Awaited<ReturnType<typeof person>>;

async function addPasskey(h: Harness, u: Person, dev = new SoftAuthenticator()) {
  const options = await pk.registerOptions(h.ctx, await principalFor(h, u.token));
  const { id } = await pk.registerVerify(h.ctx, u.p, dev.create({ challenge: options.challenge, ...rp }), 'key');
  return { dev, id, userHandle: Buffer.from(options.user.id, 'base64url') };
}
type Passkey = Awaited<ReturnType<typeof addPasskey>>;

const assertion = (k: Passkey, challenge: string) => k.dev.get({ challenge, ...rp, userHandle: k.userHandle });
const passkeyLogin = async (h: Harness, k: Passkey) => pk.loginVerify(h.ctx, assertion(k, (await pk.loginOptions(h.ctx, { ...meta, ip: `192.0.2.${++n % 250}` })).challenge), meta);
const passkeyReauth = async (h: Harness, u: Person, k: Passkey) => pk.reauthVerify(h.ctx, u.p, assertion(k, (await pk.reauthOptions(h.ctx, u.p)).challenge));

/** Run one OIDC round trip; `before` runs between the redirect out and back. */
async function oidcTrip(h: Harness, mode: 'login' | 'link' | 'reauth', principal: Person['p'] | null, back: Person['p'] | null = principal) {
  const st = await oidc.start(h.ctx, { mode, principal }, { ...meta, ip: `192.0.2.${++n % 250}` });
  const state = new URL(st.url).searchParams.get('state')!;
  return oidc.callback(h.ctx, { query: new URLSearchParams({ code: 'abc', state }), binding: st.binding, principal: back }, meta);
}
const nowSeconds = (h: Harness) => Math.floor(h.clock.t / 1000);
const claimsFor = (h: Harness, subject: string, over: Partial<Harness['oidc']['claims']> = {}) => {
  h.oidc.claims = { issuer: 'https://idp.test', subject, email: `${subject}@idp.test`, emailVerified: true, authTime: nowSeconds(h), ...over };
};
async function link(h: Harness, u: Person, subject = `sub-${u.userId}`) {
  claimsFor(h, subject);
  await oidcTrip(h, 'link', u.p);
  return subject;
}
async function oidcReauth(h: Harness, u: Person, subject: string) {
  claimsFor(h, subject);
  return oidcTrip(h, 'reauth', u.p);
}

/** An account already switched to a passwordless mode, with both credentials set up. */
async function passwordless(h: Harness, mode: (typeof PASSWORDLESS)[number]) {
  const u = await person(h);
  const k = await addPasskey(h, u);
  const subject = await link(h, u);
  if (mode === 'oidc') await oidcReauth(h, u, subject);
  else await passkeyReauth(h, u, k);
  await modes.changeSignInMode(h.ctx, u.p, mode);
  return { ...u, k, subject };
}

/**
 * Start operations while another connection holds the user row, wait until each
 * is blocked on it, apply `change` in the holding transaction and commit. Proves
 * what an operation does when the world changed between its check and its write.
 */
async function whileLocked<T>(h: Harness, userId: Id, start: () => Promise<T>[], change: (q: (sql: string, params?: unknown[]) => Promise<unknown>) => Promise<unknown>): Promise<T[]> {
  const c = await h.ctx.db.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE', [userId]);
    const running = start();
    const all = Promise.all(running);
    all.catch(() => undefined);
    for (let i = 0; ; i++) {
      const waiting = (await c.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rows[0].n;
      if (waiting >= running.length) break;
      assert.ok(i < 500, `only ${waiting} of ${running.length} operations reached the lock`);
      await new Promise((r) => setTimeout(r, 10));
      await c.query('SELECT pg_stat_clear_snapshot()');
    }
    await change((sql, params) => c.query(sql, params));
    await c.query('COMMIT');
    return await all;
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    c.release();
  }
}
const goPasswordless = (userId: Id, mode = 'passkey') => async (q: (sql: string, params?: unknown[]) => Promise<unknown>) => {
  await q('UPDATE users SET sign_in_mode = $2 WHERE id = $1', [userId, mode]);
  await q('DELETE FROM password_credentials WHERE user_id = $1', [userId]);
};

// ---------- HTTP ----------
type Res = { status: number; json: any; headers: Headers };
type Client = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<Res>;
async function web(h: Harness, fn: (w: { anon: Client; as(token: string, csrf: string, extra?: string): Client; signIn(email: string): Promise<Client> }) => Promise<void>) {
  const app = createApp({ routes: [...authRoutes(h.ctx), ...adminRoutes(h.ctx)], authenticator: h.auth, publicOrigin: ORIGIN, ipTrust: h.ctx.config.ipTrust });
  const server = createServer((q, s) => void app(q, s));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = (cookie: string, csrf: string): Client => async (method, path, body, headers = {}) => {
    const res = await fetch(base + path, { method, redirect: 'manual', headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie, 'x-csrf-token': csrf } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status: res.status, json: text && /json/.test(res.headers.get('content-type') ?? '') ? JSON.parse(text) : null, headers: res.headers };
  };
  const signIn = async (email: string) => {
    const res = await client('', '')('POST', '/v1/auth/login', { email, password: PW });
    assert.equal(res.status, 200);
    return client(res.headers.getSetCookie()[0]!.split(';')[0]!, res.json.csrf_token);
  };
  try { await fn({ anon: client('', ''), as: (token, csrf, extra) => client(`dl_session=${token}${extra ? `; ${extra}` : ''}`, csrf), signIn }); }
  finally { server.close(); server.closeAllConnections(); }
}
/** Everything a client could compare, minus what differs on every response anyway. */
const visible = (r: Res) => ({
  status: r.status,
  body: r.json && Object.fromEntries(Object.entries(r.json).filter(([k]) => !/request.?id|instance/i.test(k))),
  headers: [...r.headers.keys()].sort(),
  type: r.headers.get('content-type'),
});

// ---------- enforcement ----------
test('password sign-in is refused in every passwordless mode, exactly like a wrong password', { skip }, () => using({}, async (h) => {
  const normal = await person(h, 'normal@example.test');
  const scrypt = createRequire(import.meta.url)('node:crypto') as typeof import('node:crypto');
  await dummyHash();
  await web(h, async ({ anon }) => {
    const attempt = async (email: string, password: string) => {
      const before = (await audits(h, 'login.failed')).length;
      const spy = mock.method(scrypt, 'scrypt');
      syncBuiltinESMExports();
      let res: Res, hashes: number;
      try {
        res = await anon('POST', '/v1/auth/login', { email, password });
        hashes = spy.mock.callCount();
      } finally { spy.mock.restore(); syncBuiltinESMExports(); }
      const added = (await audits(h, 'login.failed')).slice(before);
      assert.equal(hashes, 1, `${email}: exactly one scrypt`);
      assert.equal(added.length, 1, `${email}: exactly one audit row`);
      return { res, details: added[0] };
    };
    const unknown = await attempt('nobody@example.test', PW);
    const wrong = await attempt(normal.email, 'not the password at all');
    assert.equal(unknown.res.status, 401);
    assert.equal(unknown.res.json.code, 'invalid_credentials');
    assert.deepEqual(visible(wrong.res), visible(unknown.res));
    assert.deepEqual(wrong.details, { method: 'password' });
    for (const mode of PASSWORDLESS) {
      const u = await person(h);
      await setMode(h, u.userId, mode); // the row alone must be enough, even with a password still stored
      const out = await attempt(u.email, PW);
      assert.deepEqual(visible(out.res), visible(unknown.res), mode);
      assert.deepEqual(out.details, { method: 'password', reason: 'sign_in_mode' }, mode);
      assert.equal(out.res.headers.getSetCookie().length, 0);
    }
  });
}));

test('a passwordless refusal never reaches the unverified-email, second-factor or mail branches', { skip }, () => using({ emailSignInCodes: true }, async (h) => {
  await acct.register(h.ctx, { email: 'a@example.test', password: PW }, meta);
  await h.ctx.db.query("UPDATE users SET sign_in_mode = 'passkey'");
  (h.ctx.config as { requireEmailVerification: boolean }).requireEmailVerification = true;
  const sent = h.mailer.sent.length;
  assert.equal(await code(acct.login(h.ctx, { email: 'a@example.test', password: PW }, meta)), '401 invalid_credentials');
  assert.equal(h.mailer.sent.length, sent);
  assert.equal((await rows(h, 'SELECT 1 FROM sessions')).length, 0);
}));

test('login rate limits are the same for passwordless and unknown accounts', { skip }, () => using({}, async (h) => {
  const u = await person(h, 'a@example.test');
  await setMode(h, u.userId, 'passkey');
  h.clock.t += 11 * 60_000;
  const until = async (email: string, ip: string) => {
    const seen: string[] = [];
    for (let i = 0; i < 11; i++) seen.push(await code(acct.login(h.ctx, { email, password: PW }, { ...meta, ip })));
    return seen;
  };
  assert.deepEqual(await until('a@example.test', '198.51.100.20'), await until('nobody@example.test', '198.51.100.21'));
}));

test('passkey and OIDC sign-in obey the mode', { skip }, () => using({}, async (h) => {
  for (const mode of ['any', ...PASSWORDLESS] as const) {
    const u = await person(h);
    const k = await addPasskey(h, u);
    const subject = await link(h, u);
    await setMode(h, u.userId, mode);
    const sessionsBefore = (await live(h, u.userId)).length;
    if (mode === 'oidc') {
      assert.equal(await code(passkeyLogin(h, k)), '401 invalid_credentials');
      assert.deepEqual((await audits(h, 'login.failed')).at(-1), { method: 'passkey', reason: 'sign_in_mode' });
      assert.equal((await live(h, u.userId)).length, sessionsBefore);
    } else {
      const s = await passkeyLogin(h, k);
      assert.equal(await methodOf(h, s.session.sessionId), 'passkey');
    }
    claimsFor(h, subject);
    if (mode === 'passkey') {
      const count = (await live(h, u.userId)).length;
      assert.equal(await code(oidcTrip(h, 'login', null)), '403 sign_in_method_not_allowed');
      assert.deepEqual((await audits(h, 'login.failed')).at(-1), { method: 'oidc', reason: 'sign_in_mode' });
      assert.equal((await live(h, u.userId)).length, count);
    } else {
      const out = await oidcTrip(h, 'login', null);
      assert.ok(out.kind === 'login');
      assert.equal(await methodOf(h, out.signIn.session.sessionId), 'oidc_login');
    }
  }
  // A passkey that cannot sign the challenge learns nothing about the mode.
  const u = await person(h);
  const k = await addPasskey(h, u);
  await setMode(h, u.userId, 'oidc');
  const before = (await audits(h, 'login.failed')).length;
  assert.equal(await code(pk.loginVerify(h.ctx, assertion(k, 'never-issued'), meta)), '401 invalid_credentials');
  assert.deepEqual((await audits(h, 'login.failed')).slice(before), [{ method: 'passkey' }]);
}));

test('password and authenticator re-authentication, password set and recovery are refused when passwordless', { skip }, () => using({}, async (h) => {
  for (const mode of PASSWORDLESS) {
    const u = await person(h);
    const { secret } = await acct.totpBegin(h.ctx, u.p);
    const { recoveryCodes } = await acct.totpConfirm(h.ctx, u.p, await currentTotp(h, secret));
    await setMode(h, u.userId, mode);
    const reauths = (await audits(h, 'reauth.failed')).length;
    assert.equal(await code(acct.reauthenticate(h.ctx, u.p, { password: PW }, meta)), '401 invalid_credentials');
    assert.equal(await code(acct.reauthenticate(h.ctx, u.p, { code: await nextTotp(h, secret) }, meta)), '401 invalid_credentials');
    assert.deepEqual((await audits(h, 'reauth.failed')).slice(reauths), [{ method: 'password' }, { method: 'totp' }]);
    assert.equal(await code(acct.setPassword(h.ctx, u.p, { currentPassword: PW, newPassword: `${PW} two` })), '409 password_not_allowed');
    assert.deepEqual((await audits(h, 'credential.change_refused')).at(-1), { action: 'password_set', reason: 'sign_in_mode' });

    // MFA: a pending session from before the switch cannot complete, and no recovery code is used up.
    const pending = (await rows(h, "SELECT gen_random_uuid() AS id"))[0].id as Id;
    await h.ctx.db.query("INSERT INTO sessions (id, user_id, token_hash, csrf_token, state, expires_at) VALUES ($1,$2,$3,'c','pending', now() + interval '1 day')", [pending, u.userId, `t-${pending}`]);
    const who = { sessionId: pending, userId: u.userId };
    assert.equal(await code(acct.completeMfa(h.ctx, who, { recoveryCode: recoveryCodes[0] }, meta)), '401 invalid_code');
    assert.equal(await code(acct.completeEmailMfa(h.ctx, who, { code: '12345678' }, meta)), '401 invalid_code');
    assert.equal((await audits(h, 'login.mfa_failed')).length >= 2, true);
    assert.equal((await rows(h, 'SELECT 1 FROM recovery_codes WHERE user_id = $1 AND used_at IS NOT NULL', [u.userId])).length, 0);

    const refused = (await audits(h, 'recovery.refused')).length;
    assert.equal(await code(acct.recoveryComplete(h.ctx, { email: u.email, code: '12345678', newPassword: `${PW} two` }, { ...meta, ip: u.ip })), '400 invalid_code');
    assert.deepEqual((await audits(h, 'recovery.refused')).slice(refused), [{ reason: 'sign_in_mode' }]);
    assert.equal((await modeOf(h, u.userId)), mode);
  }
}));

test('recovery mail for a passwordless account carries no code and the public answer is identical', { skip }, () => using({}, async (h) => {
  const normal = await person(h, 'normal@example.test');
  const bare = await person(h, 'bare@example.test');
  await setMode(h, bare.userId, 'passkey_or_oidc');
  h.mailer.sent.length = 0;
  await web(h, async ({ anon }) => {
    const seen = [];
    for (const email of [normal.email, bare.email, 'nobody@example.test']) seen.push(visible(await anon('POST', '/v1/auth/recovery/request', { email })));
    assert.equal(seen[0]!.status, 202);
    assert.deepEqual(seen[1], seen[0]);
    assert.deepEqual(seen[2], seen[0]);
  });
  for (let i = 0; h.mailer.sent.length < 2 && i < 200; i++) await new Promise((r) => setTimeout(r, 10));
  const notice = h.mailer.sent.find((m) => m.to === bare.email)!;
  assert.match(notice.text, /signs in without a password/);
  assert.doesNotMatch(notice.text, /\d{8}/);
  assert.match(h.mailer.sent.find((m) => m.to === normal.email)!.text, /\d{8}/);
  assert.equal((await rows(h, 'SELECT 1 FROM one_time_codes WHERE user_id = $1', [bare.userId])).length, 0);
  assert.deepEqual(await audits(h, 'recovery.refused'), [{ reason: 'sign_in_mode' }]);
}));

// ---------- switching ----------
test('a passwordless switch needs a recent confirmation with the credential that will remain', { skip }, () => using({}, async (h) => {
  const u = await person(h);
  const k = await addPasskey(h, u);
  await link(h, u);
  const as = async (method: string | null) => h.ctx.db.query('UPDATE sessions SET auth_method = $2, authenticated_at = $3 WHERE id = $1', [u.p.sessionId, method, h.ctx.now()]);
  const allowed: Record<string, string[]> = { passkey: ['passkey'], oidc: ['oidc'], passkey_or_oidc: ['passkey', 'oidc'] };
  for (const mode of PASSWORDLESS) {
    // NULL is a session from before the migration; oidc_login is an ordinary, possibly silent, sign-in.
    for (const method of [null, 'password', 'totp', 'passkey', 'oidc', 'oidc_login']) {
      if (method && allowed[mode]!.includes(method)) continue;
      h.clock.t += 11 * 60_000; // clear of the rate limit
      await as(method);
      assert.equal(await code(modes.changeSignInMode(h.ctx, u.p, mode)), '403 reauth_required', `${mode} after ${method}`);
    }
    h.clock.t += 11 * 60_000;
    await as(allowed[mode]![0]!);
    h.clock.t += h.ctx.config.reauthWindowMs + 1;
    assert.equal(await code(modes.changeSignInMode(h.ctx, u.p, mode)), '403 reauth_required', `${mode} stale`);
  }
  assert.equal(await hasPassword(h, u.userId), true);
  assert.equal(await modeOf(h, u.userId), 'any');
  const refusal = (await audits(h, 'account.sign_in_mode_refused')).at(-1);
  assert.deepEqual(refusal, { from: 'any', to: 'passkey_or_oidc', reason: 'reauth_required' });

  h.clock.t += 11 * 60_000;
  await h.ctx.db.query('DELETE FROM passkeys WHERE id = $1', [k.id]);
  await as('passkey');
  assert.equal(await code(modes.changeSignInMode(h.ctx, u.p, 'passkey')), '409 credential_required');
  assert.equal(await code(modes.changeSignInMode(h.ctx, u.p, 'passkey_or_oidc')), '403 reauth_required', 'what was proven is gone, though another method exists');
  // An identity from an issuer that is no longer in force does not count, and neither does an unconfigured provider.
  await as('oidc');
  await h.ctx.db.query("UPDATE oidc_identities SET issuer = 'https://old.test'");
  (h.ctx.config as { oidc: unknown }).oidc = { issuer: 'https://idp.test/', clientId: 'c', clientSecret: 's', redirectUri: 'x' };
  assert.equal(await code(modes.changeSignInMode(h.ctx, u.p, 'oidc')), '409 credential_required');
  await h.ctx.db.query("UPDATE oidc_identities SET issuer = 'https://idp.test'");
  assert.equal(await code(modes.changeSignInMode({ ...h.ctx, oidc: null }, u.p, 'oidc')), '409 credential_required');
  assert.equal(await code(modes.changeSignInMode(h.ctx, u.p, 'sometimes')), '400 invalid_request');
  assert.equal(await code(modes.changeSignInMode(h.ctx, u.p, 'oidc')), 'ok');
}));

test('switching is rate limited per account', { skip }, () => using({}, async (h) => {
  const u = await person(h);
  for (let i = 0; i < 10; i++) await modes.changeSignInMode(h.ctx, u.p, 'any');
  assert.equal(await code(modes.changeSignInMode(h.ctx, u.p, 'any')), '429 rate_limited');
}));

test('switching deletes the password, revokes other sessions, kills codes and pending sign-ins, and leaves API keys', { skip }, () => keyWorld(async (w) => {
  const h = w.h;
  const u = await person(h);
  const k = await addPasskey(h, u);
  const { secret } = await acct.totpBegin(h.ctx, u.p);
  await acct.totpConfirm(h.ctx, u.p, await currentTotp(h, secret));
  const other = await passkeyLogin(h, k); // another device; enrolling the authenticator ended any older one
  const pending = await acct.login(h.ctx, { email: u.email, password: PW }, { ...meta, ip: u.ip });
  assert.equal(pending.mfaRequired, true);
  await (await acct.recoveryRequest(h.ctx, { email: u.email }, meta)).delivery;
  const recovery = h.mailer.sent.at(-1)!.text.match(/\d{8}/)![0];
  await h.ctx.db.query("INSERT INTO one_time_codes (id, user_id, purpose, code_hash, created_at, expires_at) VALUES (gen_random_uuid(), $1, 'sign_in', 'h', now(), now() + interval '1 day')", [u.userId]);
  await pk.reauthOptions(h.ctx, u.p); // an open ceremony
  const key = await w.mint({ id: u.userId, email: u.email, role: 'user', principal: u.p, ctx: { principal: u.p } });

  await passkeyReauth(h, u, k);
  const open = await pk.reauthOptions(h.ctx, u.p);
  const out = await modes.changeSignInMode(h.ctx, u.p, 'passkey');
  assert.deepEqual(out, { signInMode: 'passkey', passwordRemoved: true, sessionsRevoked: 2 });
  assert.equal(await hasPassword(h, u.userId), false);
  assert.deepEqual((await live(h, u.userId)).map((s) => s.id), [u.p.sessionId]);
  assert.equal(await h.auth.resolveSession(other.session.token), null);
  assert.equal(await h.auth.resolveSession(pending.session.token), null);
  assert.equal((await rows(h, 'SELECT 1 FROM one_time_codes WHERE user_id = $1 AND consumed_at IS NULL', [u.userId])).length, 0);
  assert.equal((await rows(h, 'SELECT 1 FROM auth_challenges WHERE user_id = $1 AND consumed_at IS NULL', [u.userId])).length, 0);
  assert.equal(await code(pk.reauthVerify(h.ctx, u.p, assertion(k, open.challenge))), '401 invalid_credentials', 'ceremony opened before the switch');
  assert.equal((await w.call('GET', '/v1/me', { token: key.token })).status, 200, 'API keys survive');
  assert.deepEqual((await audits(h, 'account.sign_in_mode_changed')).at(-1), { from: 'any', to: 'passkey', password_removed: true });
  assert.equal((await rows(h, 'SELECT 1 FROM totp_credentials WHERE user_id = $1', [u.userId])).length, 1, 'the authenticator is kept, inert');

  // Passwordless to passwordless revokes other sessions too.
  const again = await passkeyLogin(h, k);
  await link(h, u);
  await passkeyReauth(h, u, k);
  assert.deepEqual(await modes.changeSignInMode(h.ctx, u.p, 'passkey_or_oidc'), { signInMode: 'passkey_or_oidc', passwordRemoved: false, sessionsRevoked: 1 });
  assert.equal(await h.auth.resolveSession(again.session.token), null);
  // Unchanged: nothing happens.
  assert.deepEqual(await modes.changeSignInMode(h.ctx, u.p, 'passkey_or_oidc'), { signInMode: 'passkey_or_oidc', passwordRemoved: false, sessionsRevoked: 0 });

  // Back to any: an ordinary fresh session is enough, no password returns, and one can be added.
  await passkeyReauth(h, u, k);
  assert.equal((await modes.changeSignInMode(h.ctx, u.p, 'any')).sessionsRevoked, 0);
  assert.equal(await hasPassword(h, u.userId), false);
  await acct.setPassword(h.ctx, await principalFor(h, u.token), { newPassword: `${PW} anew` });
  assert.equal(await code(acct.login(h.ctx, { email: u.email, password: `${PW} anew` }, { ...meta, ip: '198.51.100.40' })), 'ok');
  assert.equal(await code(acct.recoveryComplete(h.ctx, { email: u.email, code: recovery, newPassword: `${PW} old` }, meta)), '400 invalid_code', 'the old code stayed dead');
}));

test('each passwordless mode protects its last usable credential', { skip }, () => using({}, async (h) => {
  const a = await passwordless(h, 'passkey');
  const identity = async (userId: Id) => (await rows(h, 'SELECT id FROM oidc_identities WHERE user_id = $1', [userId]))[0].id as Id;
  await oidc.unlink(h.ctx, a.p, await identity(a.userId)); // an identity is not what this mode uses
  assert.equal(await code(pk.remove(h.ctx, a.p, a.k.id)), '409 last_credential');
  assert.deepEqual((await audits(h, 'credential.change_refused')).at(-1), { action: 'credential.passkey_removed', reason: 'last_credential' });
  await addPasskey(h, a); // adding is allowed in every mode
  await link(h, a);
  assert.equal(await code(pk.remove(h.ctx, a.p, a.k.id)), 'ok');

  const b = await passwordless(h, 'oidc');
  await pk.remove(h.ctx, b.p, b.k.id);
  await addPasskey(h, b);
  assert.equal(await code(oidc.unlink(h.ctx, b.p, await identity(b.userId))), '409 last_credential', 'a passkey does not stand in for the provider');

  const c = await passwordless(h, 'passkey_or_oidc');
  await pk.remove(h.ctx, c.p, c.k.id);
  assert.equal(await code(oidc.unlink(h.ctx, c.p, await identity(c.userId))), '409 last_credential');
  await addPasskey(h, c);
  assert.equal(await code(oidc.unlink(h.ctx, c.p, await identity(c.userId))), 'ok');
}));

// ---------- races ----------
test('a sign-in or recovery that passed its checks before the switch committed is refused after it', { skip }, () => using({}, async (h) => {
  {
    const u = await person(h);
    const before = (await live(h, u.userId)).length;
    const [out] = await whileLocked(h, u.userId, () => [code(acct.login(h.ctx, { email: u.email, password: PW }, { ...meta, ip: u.ip }))], goPasswordless(u.userId));
    assert.equal(out, '401 invalid_credentials');
    assert.equal((await live(h, u.userId)).length, before);
    assert.deepEqual((await audits(h, 'login.failed')).at(-1), { method: 'password', reason: 'sign_in_mode' });
  }
  {
    const u = await person(h);
    const k = await addPasskey(h, u);
    const challenge = (await pk.loginOptions(h.ctx, meta)).challenge;
    const [out] = await whileLocked(h, u.userId, () => [code(pk.loginVerify(h.ctx, assertion(k, challenge), meta))], goPasswordless(u.userId, 'oidc'));
    assert.equal(out, '401 invalid_credentials');
    assert.equal((await live(h, u.userId)).length, 1);
  }
  {
    const u = await person(h);
    const subject = await link(h, u);
    claimsFor(h, subject);
    const [out] = await whileLocked(h, u.userId, () => [code(oidcTrip(h, 'login', null))], goPasswordless(u.userId, 'passkey'));
    assert.equal(out, '403 sign_in_method_not_allowed');
    assert.equal((await live(h, u.userId)).length, 1);
  }
  {
    const u = await person(h);
    await (await acct.recoveryRequest(h.ctx, { email: u.email }, meta)).delivery;
    const sent = h.mailer.sent.at(-1)!.text.match(/\d{8}/)![0];
    const [out] = await whileLocked(h, u.userId, () => [code(acct.recoveryComplete(h.ctx, { email: u.email, code: sent, newPassword: `${PW} two` }, meta))], goPasswordless(u.userId));
    assert.equal(out, '400 invalid_code');
    assert.equal(await hasPassword(h, u.userId), false);
  }
  {
    const u = await person(h);
    const [out] = await whileLocked(h, u.userId, () => [code(acct.setPassword(h.ctx, u.p, { currentPassword: PW, newPassword: `${PW} two` }))], goPasswordless(u.userId));
    assert.equal(out, '409 password_not_allowed');
    assert.equal(await hasPassword(h, u.userId), false);
  }
  {
    const u = await person(h);
    await h.ctx.db.query('UPDATE sessions SET auth_method = NULL WHERE id = $1', [u.p.sessionId]);
    const [out] = await whileLocked(h, u.userId, () => [code(acct.reauthenticate(h.ctx, u.p, { password: PW }, meta))], goPasswordless(u.userId));
    assert.equal(out, '401 invalid_credentials');
    assert.equal(await methodOf(h, u.p.sessionId), null);
  }
  {
    const u = await person(h);
    const { secret } = await acct.totpBegin(h.ctx, u.p);
    await acct.totpConfirm(h.ctx, u.p, await currentTotp(h, secret));
    const pending = await acct.login(h.ctx, { email: u.email, password: PW }, { ...meta, ip: u.ip });
    const next = await nextTotp(h, secret);
    const [out] = await whileLocked(h, u.userId, () => [code(acct.completeMfa(h.ctx, { sessionId: pending.session.sessionId, userId: u.userId }, { code: next }, meta))], goPasswordless(u.userId));
    assert.equal(out, '401 invalid_code');
    assert.equal((await live(h, u.userId)).filter((s) => s.state === 'active').length, 1);
  }
  {
    // A password changed while the old one was being verified no longer signs in.
    const u = await person(h);
    const [out] = await whileLocked(h, u.userId, () => [code(acct.login(h.ctx, { email: u.email, password: PW }, { ...meta, ip: u.ip }))],
      (q) => q("UPDATE password_credentials SET hash = 'changed' WHERE user_id = $1", [u.userId]));
    assert.equal(out, '401 invalid_credentials');
  }
}));

test('one pending session completes its second factor once', { skip }, () => using({ emailSignInCodes: true }, async (h) => {
  await acct.register(h.ctx, { email: 'a@example.test', password: PW }, meta);
  const pending = await acct.login(h.ctx, { email: 'a@example.test', password: PW }, meta);
  const sent = h.mailer.sent.at(-1)!.text.match(/\d{8}/)![0];
  const who = { sessionId: pending.session.sessionId, userId: pending.userId };
  const out = await Promise.all([code(acct.completeEmailMfa(h.ctx, who, { code: sent }, meta)), code(acct.completeEmailMfa(h.ctx, who, { code: sent }, meta))]);
  assert.equal(out.filter((o) => o === 'ok').length, 1, out.join(', '));
  assert.equal((await live(h, pending.userId)).length, 1);
}));

test('concurrent switches against removal, sign-in and recovery never leave what the mode forbids', { skip }, () => using({}, async (h) => {
  for (let i = 0; i < 8; i++) {
    const u = await person(h);
    const k = await addPasskey(h, u);
    await passkeyReauth(h, u, k);
    await (await acct.recoveryRequest(h.ctx, { email: u.email }, { ...meta, ip: u.ip })).delivery;
    const sent = h.mailer.sent.at(-1)!.text.match(/\d{8}/)![0];
    const ops = [
      () => code(modes.changeSignInMode(h.ctx, u.p, 'passkey')),
      () => code(pk.remove(h.ctx, u.p, k.id)),
      () => code(acct.login(h.ctx, { email: u.email, password: PW }, { ...meta, ip: u.ip })),
      () => code(acct.recoveryComplete(h.ctx, { email: u.email, code: sent, newPassword: PW }, { ...meta, ip: u.ip })),
    ];
    // Rotate the start order so that each operation gets to go first.
    const out = await Promise.all([...ops.slice(i % 4), ...ops.slice(0, i % 4)].map((f) => f()));
    const mode = await modeOf(h, u.userId);
    if (mode === 'passkey') {
      assert.equal(await hasPassword(h, u.userId), false, `run ${i}: ${out}`);
      assert.equal((await rows(h, 'SELECT 1 FROM passkeys WHERE user_id = $1', [u.userId])).length, 1, `run ${i}: ${out}`);
      assert.deepEqual((await live(h, u.userId)).filter((s) => s.id !== u.p.sessionId), [], `run ${i}: ${out}`);
    } else assert.equal(await hasPassword(h, u.userId), true, `run ${i}: ${out}`);
  }
}));

test('switch and removal queued on the same lock keep one usable credential', { skip }, () => using({}, async (h) => {
  for (const first of ['switch', 'remove'] as const) {
    const u = await person(h);
    const k = await addPasskey(h, u);
    await passkeyReauth(h, u, k);
    const ops = { switch: () => code(modes.changeSignInMode(h.ctx, u.p, 'passkey')), remove: () => code(pk.remove(h.ctx, u.p, k.id)) };
    const out = await whileLocked(h, u.userId, () => (first === 'switch' ? [ops.switch(), ops.remove()] : [ops.remove(), ops.switch()]), async () => undefined);
    assert.equal(out.filter((o) => o === 'ok').length, 1, `${first}: ${out}`);
    const passkeys = (await rows(h, 'SELECT 1 FROM passkeys WHERE user_id = $1', [u.userId])).length;
    assert.ok(passkeys === 1 || await hasPassword(h, u.userId), `${first}: ${out}`);
  }
}));

// ---------- passkey re-authentication ----------
test('passkey re-authentication takes only the user\'s own passkey, once per challenge', { skip }, () => using({}, async (h) => {
  const a = await person(h), b = await person(h);
  const ka = await addPasskey(h, a), kb = await addPasskey(h, b);
  h.clock.t += 11 * 60_000;
  const options = await pk.reauthOptions(h.ctx, a.p); // needs a session, not a fresh one
  assert.deepEqual(options.allowCredentials!.map((c) => c.id), [ka.dev.id]);
  assert.equal(options.userVerification, 'required');
  assert.equal(await code(pk.reauthVerify(h.ctx, a.p, assertion(kb, options.challenge))), '401 invalid_credentials', 'another user\'s passkey');
  assert.equal(await code(pk.reauthVerify(h.ctx, b.p, assertion(kb, options.challenge))), '401 invalid_credentials', 'another user\'s challenge');
  assert.equal(await code(pk.reauthVerify(h.ctx, a.p, ka.dev.get({ challenge: (await pk.reauthOptions(h.ctx, a.p)).challenge, ...rp, uv: false }))), '401 invalid_credentials', 'no user verification');
  assert.equal(await code(pk.reauthVerify(h.ctx, a.p, assertion(ka, (await pk.loginOptions(h.ctx, meta)).challenge))), '401 invalid_credentials', 'a sign-in challenge');
  assert.equal((await audits(h, 'reauth.failed')).length, 4);
  const fresh = await pk.reauthOptions(h.ctx, a.p);
  assert.equal(await code(pk.reauthVerify(h.ctx, a.p, assertion(ka, fresh.challenge))), 'ok');
  assert.equal(await methodOf(h, a.p.sessionId), 'passkey');
  assert.equal((await principalFor(h, a.token)).authenticatedAt.getTime(), h.clock.t);
  assert.equal(await code(pk.reauthVerify(h.ctx, a.p, assertion(ka, fresh.challenge))), '401 invalid_credentials', 'replay');

  await setMode(h, a.userId, 'oidc');
  assert.equal(await code(pk.reauthOptions(h.ctx, a.p)), '403 sign_in_method_not_allowed');
  assert.equal(await code(pk.reauthVerify(h.ctx, a.p, {})), '403 sign_in_method_not_allowed');
  assert.deepEqual((await audits(h, 'reauth.failed')).at(-1), { method: 'passkey' });
}));

// ---------- OIDC re-authentication ----------
test('OIDC re-authentication needs the same user and session, a linked identity and a recent auth_time', { skip }, () => using({}, async (h) => {
  const a = await person(h), b = await person(h);
  const subject = await link(h, a);
  const theirs = await link(h, b);
  h.clock.t += 11 * 60_000;
  const second = await acct.login(h.ctx, { email: a.email, password: PW }, { ...meta, ip: a.ip });
  h.clock.t += 11 * 60_000;
  const before = await principalFor(h, a.token);
  const bad = async (label: string, over: Partial<Harness['oidc']['claims']>, sub = subject, back: Person['p'] | null = a.p) => {
    claimsFor(h, sub, over);
    assert.equal(await code(oidcTrip(h, 'reauth', a.p, back)), '403 oidc_reauth_failed', label);
  };
  await bad('unlinked subject', {}, 'someone-else');
  await bad('another user\'s subject', {}, theirs);
  await bad('another issuer', { issuer: 'https://other.test' });
  await bad('another session', {}, subject, await principalFor(h, second.session.token));
  await bad('another user', {}, subject, b.p);
  await bad('signed out', {}, subject, null);
  await bad('no auth_time', { authTime: null });
  await bad('auth_time absent', { authTime: undefined as never });
  await bad('stale auth_time', { authTime: nowSeconds(h) - 61 });
  assert.equal((await principalFor(h, a.token)).authenticatedAt.getTime(), before.authenticatedAt.getTime());
  assert.equal((await audits(h, 'reauth.failed')).length, 9);

  claimsFor(h, subject, { authTime: nowSeconds(h) - 60 }); // clock skew
  assert.deepEqual(await oidcTrip(h, 'reauth', a.p), { kind: 'reauth' });
  assert.equal(await methodOf(h, a.p.sessionId), 'oidc');
  assert.equal((await principalFor(h, a.token)).authenticatedAt.getTime(), h.clock.t);
  assert.equal((h.oidc.last as { reauth?: boolean }).reauth, true, 'the provider is asked to sign the user in again');
  claimsFor(h, subject);
  await oidcTrip(h, 'login', null);
  assert.equal((h.oidc.last as { reauth?: boolean }).reauth, undefined);
  assert.equal(await code(oidc.start(h.ctx, { mode: 'reauth', principal: null }, meta)), '401 unauthenticated');

  await setMode(h, a.userId, 'passkey');
  assert.equal(await code(oidcTrip(h, 'reauth', a.p)), '403 sign_in_method_not_allowed');
  assert.deepEqual((await audits(h, 'reauth.failed')).at(-1), { method: 'oidc' });
}));

test('the provider is asked with prompt=login and no max_age, and name and auth_time are read from the ID token', async () => {
  const issuer = 'https://idp.example.test';
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  let extra: Record<string, unknown> = {};
  const fetched = mock.method(globalThis, 'fetch', async (url: string | URL) => {
    const body = String(url).includes('.well-known')
      ? { issuer, authorization_endpoint: `${issuer}/auth`, token_endpoint: `${issuer}/token`, response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'], jwks_uri: `${issuer}/jwks` }
      : { access_token: 'a', token_type: 'bearer', id_token: `${b64({ alg: 'RS256' })}.${b64({ iss: issuer, sub: 's', aud: 'client', nonce: 'n', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300, ...extra })}.c2ln` };
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  });
  try {
    const provider = oidc.createOidcProvider({ issuer, clientId: 'client', clientSecret: 'secret', redirectUri: `${ORIGIN}/v1/auth/oidc/callback` });
    const plain = new URL(await provider.authorizationUrl({ state: 's', nonce: 'n', codeVerifier: 'v'.repeat(43) })).searchParams;
    const again = new URL(await provider.authorizationUrl({ state: 's', nonce: 'n', codeVerifier: 'v'.repeat(43), reauth: true })).searchParams;
    assert.equal(plain.get('scope'), 'openid email profile');
    assert.equal(plain.get('prompt'), null);
    assert.equal(again.get('prompt'), 'login');
    assert.equal(again.get('max_age'), null);
    const exchange = () => provider.exchange({ callbackUrl: `${ORIGIN}/v1/auth/oidc/callback?code=c&state=s`, state: 's', nonce: 'n', codeVerifier: 'v'.repeat(43) });
    extra = { auth_time: 1_900_000_000, name: ' Ada Lovelace ', preferred_username: 'ada', email: 'Ada@Example.test', email_verified: true };
    assert.deepEqual(await exchange(), { issuer, subject: 's', email: 'ada@example.test', emailVerified: true, authTime: 1_900_000_000, displayName: 'Ada Lovelace' });
    extra = { preferred_username: 'ada' };
    assert.deepEqual(await exchange(), { issuer, subject: 's', email: null, emailVerified: false, authTime: null, displayName: 'ada' });
  } finally { fetched.mock.restore(); }
});

test('the callback sends linking and re-authentication errors to the account page, sign-in errors to the sign-in page', { skip }, () => using({}, async (h) => {
  const u = await person(h);
  const subject = await link(h, u);
  const csrf = (await rows(h, 'SELECT csrf_token FROM sessions WHERE id = $1', [u.p.sessionId]))[0].csrf_token as string;
  await web(h, async ({ anon, as }) => {
    const trip = async (mode: string, client: Client) => {
      const st = await client('POST', '/v1/auth/oidc/start', { mode });
      assert.equal(st.status, 200, JSON.stringify(st.json));
      const binding = st.headers.getSetCookie()[0]!.split(';')[0]!;
      const state = new URL(st.json.authorization_url).searchParams.get('state')!;
      const back = client === anon ? anon : as(u.token, csrf, binding);
      return back('GET', `/v1/auth/oidc/callback?code=c&state=${state}`, undefined, { accept: 'text/html', ...(client === anon ? { cookie: binding } : {}) });
    };
    const signedIn = as(u.token, csrf);
    claimsFor(h, subject);
    assert.equal((await trip('reauth', signedIn)).headers.get('location'), '/#/account?reauthed=1');
    claimsFor(h, subject, { authTime: null });
    assert.equal((await trip('reauth', signedIn)).headers.get('location'), '/#/account?error=oidc_reauth_failed');
    h.oidc.reject = true;
    assert.equal((await trip('link', signedIn)).headers.get('location'), '/#/account?error=oidc_failed');
    assert.equal((await trip('login', signedIn)).headers.get('location'), '/#/signin?error=oidc_failed');
    assert.equal((await trip('login', anon)).headers.get('location'), '/#/signin?error=oidc_failed');
    h.oidc.reject = false;
    await setMode(h, u.userId, 'passkey');
    claimsFor(h, subject);
    assert.equal((await trip('login', anon)).headers.get('location'), '/#/signin?error=sign_in_method_not_allowed');
  });
}));

// ---------- resets ----------
test('an administrator reset returns the account to any, signs it out, sets no password and keeps API keys', { skip }, () => keyWorld(async (w) => {
  const h = w.h;
  const admin = await person(h, 'admin@example.test');
  await h.ctx.db.query("UPDATE users SET instance_role = 'admin' WHERE id = $1", [admin.userId]);
  const u = await passwordless(h, 'passkey');
  const key = await w.mint({ id: u.userId, email: u.email, role: 'user', principal: u.p, ctx: { principal: u.p } });
  await pk.reauthOptions(h.ctx, u.p);
  await web(h, async ({ signIn }) => {
    const root = await signIn(admin.email);
    const me = (await root('GET', '/v1/auth/session')).json.account;
    assert.equal(me.signInMode, 'any');
    const listed = (await root('GET', '/v1/admin/users')).json.items;
    assert.deepEqual(listed.map((x: any) => [x.email, x.signInMode]), [[admin.email, 'any'], [u.email, 'passkey']]);
    const reset = (id: string) => root('POST', `/v1/admin/users/${id}/sign-in-mode/reset`);
    assert.equal((await reset(admin.userId)).json.code, 'cannot_change_self');
    h.clock.t += h.ctx.config.reauthWindowMs + 1;
    assert.equal((await reset(u.userId)).json.code, 'reauth_required');
    await root('POST', '/v1/auth/reauth', { password: PW });
    assert.equal((await reset(u.userId)).status, 204);
    assert.equal((await reset(u.userId)).json.code, 'sign_in_mode_unchanged');
  });
  assert.equal(await modeOf(h, u.userId), 'any');
  assert.equal(await hasPassword(h, u.userId), false);
  assert.deepEqual(await live(h, u.userId), []);
  assert.equal((await rows(h, 'SELECT 1 FROM auth_challenges WHERE user_id = $1 AND consumed_at IS NULL', [u.userId])).length, 0);
  assert.equal((await w.call('GET', '/v1/me', { token: key.token })).status, 200);
  assert.deepEqual(await audits(h, 'admin.sign_in_mode_reset'), [{ from: 'passkey' }]);
}));

test('a plain user cannot reset anyone', { skip }, () => using({}, async (h) => {
  await person(h, 'admin@example.test');
  const u = await person(h), other = await person(h);
  await setMode(h, other.userId, 'passkey');
  await web(h, async ({ signIn }) => {
    assert.equal((await (await signIn(u.email))('POST', `/v1/admin/users/${other.userId}/sign-in-mode/reset`)).status, 403);
  });
  assert.equal(await modeOf(h, other.userId), 'passkey');
}));

test('operator CLI: reset-mode and reset-password', { skip }, () => using({}, async (h) => {
  const script = fileURLToPath(new URL('../scripts/auth-admin.ts', import.meta.url));
  const url = (h.ctx.db as unknown as { options: { connectionString: string } }).options.connectionString;
  const cli = (args: string[], env: Record<string, string> = {}) => promisify(execFile)(process.execPath, [script, ...args], { env: { ...process.env, DATABASE_URL: url, ...env } });
  const u = await passwordless(h, 'oidc');
  await cli(['reset-mode', u.email.toUpperCase()]);
  assert.equal(await modeOf(h, u.userId), 'any');
  assert.equal(await hasPassword(h, u.userId), false);
  assert.deepEqual(await live(h, u.userId), []);
  assert.deepEqual(await audits(h, 'recovery.operator_sign_in_mode_reset'), [{ from: 'oidc' }]);
  await setMode(h, u.userId, 'passkey');
  await assert.rejects(cli(['reset-password', u.email]), /usage/);
  await cli(['reset-password', u.email], { DRIVELOOM_NEW_PASSWORD: `${PW} operator` });
  assert.equal(await modeOf(h, u.userId), 'any');
  assert.equal(await code(acct.login(h.ctx, { email: u.email, password: `${PW} operator` }, { ...meta, ip: '198.51.100.60' })), 'ok');
  await assert.rejects(cli(['reset-mode', 'nobody@example.test']), /No such account/);
}));

test('removing or changing the provider is blocked while an oidc-only account depends on it', { skip }, () => using({}, async (h) => {
  const admin = await person(h, 'admin@example.test');
  const u = await person(h);
  await web(h, async ({ signIn }) => {
    const root = await signIn(admin.email);
    const body = { issuer: 'https://idp.test', clientId: 'driveloom', clientSecret: 'secret' };
    assert.equal((await root('PUT', '/v1/admin/settings/oidc', body)).status, 200);
    await link(h, u);
    await addPasskey(h, u);
    await h.ctx.db.query('DELETE FROM password_credentials WHERE user_id = $1', [u.userId]);
    // With a passkey and `any`, the account does not depend on the provider...
    assert.equal((await root('PUT', '/v1/admin/settings/oidc', { ...body, issuer: 'https://new.test' })).status, 200);
    assert.equal((await root('PUT', '/v1/admin/settings/oidc', body)).status, 200);
    await setMode(h, u.userId, 'oidc'); // ...but in this mode the passkey no longer helps.
    for (const [method, payload] of [['PUT', { ...body, issuer: 'https://new.test' }], ['PUT', { ...body, enabled: false }], ['DELETE', undefined]] as const) {
      const res = await root(method, '/v1/admin/settings/oidc', payload);
      assert.equal(res.json.code, 'oidc_identities_in_use', `${method} ${JSON.stringify(payload)}`);
    }
  });
}, { integrations: true }));

// ---------- registration ----------
test('registration=oidc: password sign-up behaves exactly as closed, invitations work, the provider admits new accounts', { skip }, async () => {
  const seen: unknown[] = [];
  for (const registration of ['closed', 'oidc'] as const) {
    await using({ registration }, async (h) => {
      await person(h, 'admin@example.test');
      const admin = (await rows(h, 'SELECT id FROM users'))[0].id;
      await h.ctx.db.query("INSERT INTO invites (id, token_hash, created_by, expires_at) VALUES (gen_random_uuid(), encode(sha256('invite-token'), 'hex'), $1, '2030-01-01')", [admin]);
      await web(h, async ({ anon }) => {
        const register = (email: string, extra = {}) => anon('POST', '/v1/auth/register', { email, password: PW, ...extra });
        seen.push([visible(await register('new@example.test')), visible(await register('admin@example.test')), visible(await register('x@example.test', { invite_token: 'wrong' }))]);
        assert.equal((await register('invited@example.test', { invite_token: 'invite-token' })).status, 202);
        assert.equal((await anon('GET', '/v1/auth/instance')).json.registration, registration);
      });
      claimsFor(h, 'newcomer', { displayName: `  ${'n'.repeat(90)}` });
      if (registration === 'closed') {
        assert.equal(await code(oidcTrip(h, 'login', null)), '403 registration_closed');
        return;
      }
      const out = await oidcTrip(h, 'login', null);
      assert.ok(out.kind === 'login');
      assert.equal(await methodOf(h, out.signIn.session.sessionId), 'oidc_login');
      const name = async () => (await rows(h, 'SELECT display_name FROM users WHERE id = $1', [out.signIn.userId]))[0].display_name;
      assert.equal(await name(), 'n'.repeat(80));
      h.oidc.claims = { ...h.oidc.claims, displayName: 'Renamed at the provider' };
      await oidcTrip(h, 'login', null);
      assert.equal(await name(), 'n'.repeat(80), 'never overwritten');
      const info = (await authRoutes({ ...h.ctx, oidc: null }).find((r) => r.path === '/v1/auth/instance')!.handler({} as never)) as { body: { registration: string } };
      assert.equal(info.body.registration, 'closed', 'no provider');
    });
  }
  assert.deepEqual(seen[1], seen[0]);
});

// ---------- API keys ----------
test('API keys are refused on the new routes', { skip }, () => keyWorld(async (w) => {
  const u = await w.user('owner', 'admin');
  const { token } = await w.mint(u);
  for (const [method, path] of [['PUT', '/v1/auth/sign-in-mode'], ['POST', '/v1/auth/reauth/passkey/options'], ['POST', '/v1/auth/reauth/passkey/verify'],
    ['POST', `/v1/admin/users/${u.id}/sign-in-mode/reset`]] as const) {
    const res = await w.call(method, path, { token, body: {} });
    assert.equal(res.status, 403, `${method} ${path}`);
    assert.equal(res.json.code, 'api_key_not_allowed');
  }
}));

// ---------- configuration ----------
test('registration and button label come from the environment, validated', () => {
  const env = { DRIVELOOM_PUBLIC_ORIGIN: ORIGIN, DRIVELOOM_SECRET_KEY: 'k'.repeat(32) };
  const load = (extra: Record<string, string>) => configFromEnv({ ...env, ...extra }, false);
  assert.equal(load({ DRIVELOOM_REGISTRATION: 'oidc' }).registration, 'oidc');
  assert.equal(load({ DRIVELOOM_REGISTRATION: 'open' }).registration, 'open');
  for (const v of ['OIDC', 'sso', '']) assert.equal(load({ DRIVELOOM_REGISTRATION: v }).registration, 'closed');
  assert.equal(load({}).oidcButtonText, null);
  assert.equal(load({ DRIVELOOM_OIDC_BUTTON_TEXT: '   ' }).oidcButtonText, null);
  assert.equal(load({ DRIVELOOM_OIDC_BUTTON_TEXT: ' Sign in with Pocket ID ' }).oidcButtonText, 'Sign in with Pocket ID');
  assert.equal(load({ DRIVELOOM_OIDC_BUTTON_TEXT: 'x'.repeat(60) }).oidcButtonText, 'x'.repeat(60));
  assert.throws(() => load({ DRIVELOOM_OIDC_BUTTON_TEXT: 'x'.repeat(61) }), /DRIVELOOM_OIDC_BUTTON_TEXT/);
  assert.throws(() => load({ DRIVELOOM_OIDC_BUTTON_TEXT: 'two\nlines' }), /DRIVELOOM_OIDC_BUTTON_TEXT/);
});

test('button label: environment over saved setting over the client default', { skip }, async () => {
  for (const fromEnv of [null, 'From the server']) {
    await using({ oidcButtonText: fromEnv }, async (h) => {
      const admin = await person(h, 'admin@example.test');
      await web(h, async ({ anon, signIn }) => {
        const root = await signIn(admin.email);
        const label = async () => (await anon('GET', '/v1/auth/instance')).json.oidc_button_text;
        const save = (extra: object) => root('PUT', '/v1/admin/settings/oidc', { issuer: 'https://idp.test', clientId: 'c', clientSecret: 's', ...extra });
        assert.equal(await label(), null, 'no provider, no button');
        let res = await save({});
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.deepEqual([res.json.buttonText, res.json.buttonTextFromEnv, await label()], [fromEnv ?? '', !!fromEnv, fromEnv]);
        res = await save({ buttonText: '  Use my ID ' });
        assert.deepEqual([res.json.buttonText, await label()], [fromEnv ?? 'Use my ID', fromEnv ?? 'Use my ID']);
        assert.equal((await save({})).json.buttonText, fromEnv ?? 'Use my ID', 'omitted keeps it');
        for (const bad of ['x'.repeat(61), 'a\nb', 7]) assert.equal((await save({ buttonText: bad })).status, 422, String(bad));
        res = await save({ buttonText: null });
        assert.deepEqual([res.json.buttonText, await label()], [fromEnv ?? '', fromEnv]);
      });
    }, { integrations: true, integrationEnv: { smtp: null, oidc: null, oidcButtonText: fromEnv } });
  }
});

test('a request still uploading when its session is revoked or demoted is refused', { skip }, async () => {
  await using({}, async (h) => {
    for (const [email, evict, expected] of [
      ['evicted@example.test', 'UPDATE sessions SET revoked_at = now() WHERE user_id = $1', 401],
      ['demoted@example.test', "UPDATE users SET instance_role = 'user' WHERE id = $1", 403],
    ] as const) {
      const u = await person(h, email);
      await h.ctx.db.query("UPDATE users SET instance_role = 'admin' WHERE id = $1", [u.userId]);
      const session = (await h.auth.resolveSession(u.token))!;
      let resolved!: () => void;
      const seen = new Promise<void>((r) => { resolved = r; });
      const app = createApp({
        routes: adminRoutes(h.ctx), publicOrigin: ORIGIN, ipTrust: h.ctx.config.ipTrust,
        authenticator: { resolveSession: async (t) => { const s = await h.auth.resolveSession(t); resolved(); return s; } },
      });
      const server = createServer((q, s) => void app(q, s));
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      try {
        const body = '{}';
        const req = request({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, method: 'POST', path: '/v1/admin/invites',
          headers: { cookie: `dl_session=${u.token}`, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json', 'content-length': body.length } });
        const status = new Promise<number>((res, rej) => { req.on('response', (r) => { r.resume(); res(r.statusCode!); }); req.on('error', rej); });
        req.write(body.slice(0, 1));
        await seen; // the session was accepted on the headers alone
        await h.ctx.db.query(evict, [u.userId]);
        req.end(body.slice(1));
        assert.equal(await status, expected, email);
        assert.equal((await rows(h, 'SELECT 1 FROM invites WHERE created_by = $1', [u.userId])).length, 0, email);
      } finally { server.close(); server.closeAllConnections(); }
    }
  });
});
