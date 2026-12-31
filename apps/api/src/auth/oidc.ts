// OIDC sign-in and linking. State is server-side and single-use, bound to the
// browser by a cookie, PKCE is always used, and an identity is keyed on
// issuer + subject. An existing account is never linked by email alone: the
// owner must start a link from a signed-in session.
import * as client from 'openid-client';
import { HttpProblem } from '../http/problem.ts';
import { uuidv7 } from '../ids.ts';
import type { Id } from '../types.ts';
import type { SessionPrincipal } from '../identity.ts';
import { audit, problem, rateLimit, type AuthContext, type OidcProvider } from './context.ts';
import type { OidcConfig } from './config.ts';
import { randomToken, safeEqual, sha256Hex } from './crypto.ts';
import { createSession, requireFresh } from './sessions.ts';
import { allows, confirmSession, lockUser, methodNotAllowed, reauthFailed, signInModeOf } from './sign-in-mode.ts';
import { removeGuarded, type SignIn } from './accounts.ts';
import { afterIdentityUnlinked, captureProviderPicture, pictureClaim } from '../avatars/service.ts';
import { withTx, type Tx } from '../db.ts';
import { applySignupUnits, parseUnits, type Preferences } from '../preferences.ts';

const TTL = 10 * 60_000, BOOTSTRAP_LOCK = 7_165_202, CLOCK_SKEW = 60_000;
type Meta = { ip: string; userAgent: string };

export function createOidcProvider(cfg: OidcConfig): OidcProvider {
  let conf: Promise<client.Configuration> | undefined;
  const get = () => (conf ??= client.discovery(new URL(cfg.issuer), cfg.clientId, cfg.clientSecret).catch((e) => { conf = undefined; throw e; }));
  return {
    async authorizationUrl({ state, nonce, codeVerifier, reauth }) {
      const c = await get();
      return client.buildAuthorizationUrl(c, {
        redirect_uri: cfg.redirectUri, scope: 'openid email profile', state, nonce, ...(reauth ? { prompt: 'login' } : {}),
        code_challenge: await client.calculatePKCECodeChallenge(codeVerifier), code_challenge_method: 'S256',
      }).href;
    },
    async discover() {
      const m = (await get()).serverMetadata();
      return { issuer: m.issuer, authorizationEndpoint: m.authorization_endpoint ?? null };
    },
    async exchange({ callbackUrl, state, nonce, codeVerifier }) {
      const c = await get();
      const tokens = await client.authorizationCodeGrant(c, new URL(callbackUrl), { pkceCodeVerifier: codeVerifier, expectedState: state, expectedNonce: nonce, idTokenExpected: true });
      const claims = tokens.claims();
      if (!claims) throw new Error('no id token');
      const text = (k: string) => (typeof claims[k] === 'string' ? (claims[k] as string).trim() : '');
      const picture = pictureClaim(claims['picture']);
      return {
        ...(picture ? { picture } : {}),
        issuer: claims.iss, subject: claims.sub, email: typeof claims['email'] === 'string' ? claims['email'].toLowerCase() : null, emailVerified: claims['email_verified'] === true,
        authTime: typeof claims.auth_time === 'number' ? claims.auth_time : null, displayName: text('name') || text('preferred_username') || null,
      };
    },
  };
}

type Mode = 'login' | 'link' | 'reauth';

export async function start(ctx: AuthContext, input: { mode: Mode; principal: SessionPrincipal | null; setupToken?: unknown; units?: unknown }, meta: Meta): Promise<{ url: string; binding: string }> {
  if (!ctx.oidc) throw new HttpProblem(404, 'oidc_not_configured', 'OIDC is not configured on this instance');
  await rateLimit(ctx, `oidc:ip:${meta.ip}`, 30, TTL);
  const principal = input.mode === 'login' ? null : input.principal;
  if (input.mode !== 'login' && !principal) throw new HttpProblem(401, 'unauthenticated', 'Authentication required');
  if (input.mode === 'link') requireFresh(ctx, principal!);
  // Re-authentication is how a session becomes fresh, so it does not require one.
  if (input.mode === 'reauth' && !allows(await signInModeOf(ctx, principal!.userId), 'oidc')) await reauthFailed(ctx, principal!.userId, 'oidc', methodNotAllowed());
  const reauth = input.mode === 'reauth' ? { sessionId: principal!.sessionId, startedAt: ctx.now().getTime() } : {};
  // The setup token is checked here and only the result travels with the
  // challenge, so the token never reaches the identity provider or a URL.
  const setup = input.mode === 'login' && ctx.config.setupToken !== null && typeof input.setupToken === 'string'
    && safeEqual(sha256Hex(input.setupToken), sha256Hex(ctx.config.setupToken));
  // Units chosen on the registration screen; applied only if this sign-in creates an account.
  const units = input.mode === 'login' && input.units !== undefined && input.units !== null ? parseUnits(input.units, 'units', false) : {};
  const state = randomToken(24), nonce = randomToken(24), codeVerifier = client.randomPKCECodeVerifier(), binding = randomToken(24);
  await ctx.db.query('INSERT INTO auth_challenges (id, kind, key, user_id, data, expires_at) VALUES ($1,$2,$3,$4,$5,$6)',
    [uuidv7(), 'oidc', sha256Hex(state), principal?.userId ?? null,
      { nonce, codeVerifier, mode: input.mode, binding: sha256Hex(binding), setup, units, ...reauth }, new Date(ctx.now().getTime() + TTL)]);
  // Discovery happens here on first use, so a provider that is down shows up here. It is tried again on the next request.
  try {
    return { url: await ctx.oidc.authorizationUrl({ state, nonce, codeVerifier, ...(input.mode === 'reauth' ? { reauth: true } : {}) }), binding };
  } catch (e) {
    console.error(`identity provider unreachable: ${(e as Error).message}`);
    throw new HttpProblem(503, 'oidc_unavailable', 'The identity provider cannot be reached. Try again shortly');
  }
}

export type CallbackResult = { kind: 'linked' } | { kind: 'reauth' } | { kind: 'login'; signIn: SignIn };

/** `onMode` tells the caller what the redirect was for as soon as that is known, so errors can be shown in the right place. */
export async function callback(ctx: AuthContext, input: { query: URLSearchParams; binding: string | undefined; principal: SessionPrincipal | null; onMode?: (mode: Mode) => void }, meta: Meta): Promise<CallbackResult> {
  if (!ctx.oidc) throw new HttpProblem(404, 'oidc_not_configured', 'OIDC is not configured on this instance');
  await rateLimit(ctx, `oidc:ip:${meta.ip}`, 30, TTL);
  const state = input.query.get('state');
  const invalid = () => new HttpProblem(400, 'oidc_state_invalid', 'Sign-in session is invalid or expired; start again');
  if (!state) throw invalid();
  const { rows } = await ctx.db.query<{ user_id: Id | null; data: { nonce: string; codeVerifier: string; mode: Mode; binding: string; setup?: boolean; units?: Partial<Preferences>; sessionId?: Id; startedAt?: number } }>(
    `UPDATE auth_challenges SET consumed_at = $2 WHERE key = $1 AND kind = 'oidc' AND consumed_at IS NULL AND expires_at > $2 RETURNING user_id, data`,
    [sha256Hex(state), ctx.now()]);
  const ch = rows[0];
  if (ch) input.onMode?.(ch.data.mode);
  if (!ch || !input.binding || !safeEqual(sha256Hex(input.binding), ch.data.binding)) throw invalid();
  if (input.query.get('error')) throw new HttpProblem(400, 'oidc_denied', 'The identity provider reported an error');
  let claims;
  try {
    claims = await ctx.oidc.exchange({ callbackUrl: `${ctx.config.publicOrigin}/v1/auth/oidc/callback?${input.query.toString()}`, state, nonce: ch.data.nonce, codeVerifier: ch.data.codeVerifier });
  } catch { throw new HttpProblem(400, 'oidc_failed', 'The identity provider response could not be verified'); }

  if (ch.data.mode === 'link') {
    // The browser that finishes the link must be the signed-in owner who started it.
    if (!input.principal || input.principal.userId !== ch.user_id) throw new HttpProblem(403, 'forbidden', 'Forbidden');
    const r = await ctx.db.query(
      'INSERT INTO oidc_identities (id, user_id, issuer, subject, email, created_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (issuer, subject) DO NOTHING',
      [uuidv7(), ch.user_id, claims.issuer, claims.subject, claims.email, ctx.now()]);
    if (!r.rowCount) {
      const mine = await ctx.db.query('SELECT 1 FROM oidc_identities WHERE issuer = $1 AND subject = $2 AND user_id = $3', [claims.issuer, claims.subject, ch.user_id]);
      if (!mine.rowCount) throw new HttpProblem(409, 'oidc_already_linked', 'That identity is linked to a different account');
    } else await audit(ctx.db, ch.user_id, 'credential.oidc_linked', ch.user_id, { issuer: claims.issuer }, ctx.now());
    await captureProviderPicture(ctx, claims, ch.user_id!);
    return { kind: 'linked' };
  }

  if (ch.data.mode === 'reauth') {
    const userId = ch.user_id!;
    const failed = () => reauthFailed(ctx, userId, 'oidc', new HttpProblem(403, 'oidc_reauth_failed', 'The identity provider did not confirm it is you'));
    const p = input.principal;
    if (!p || p.userId !== userId || p.sessionId !== ch.data.sessionId) return failed();
    // Without a recent auth_time there is no evidence the user was asked again.
    if (typeof claims.authTime !== 'number' || claims.authTime * 1000 < ch.data.startedAt! - CLOCK_SKEW) return failed();
    if (!allows(await signInModeOf(ctx, userId), 'oidc')) return reauthFailed(ctx, userId, 'oidc', methodNotAllowed());
    const linked = async (tx: Tx) => !!(await tx.query('SELECT 1 FROM oidc_identities WHERE issuer = $1 AND subject = $2 AND user_id = $3', [claims.issuer, claims.subject, userId])).rowCount;
    if (!(await confirmSession(ctx, p, 'oidc', linked))) return failed();
    await captureProviderPicture(ctx, claims, userId);
    return { kind: 'reauth' };
  }

  const known = await ctx.db.query<{ user_id: Id; status: string }>(
    'SELECT i.user_id, u.status FROM oidc_identities i JOIN users u ON u.id = i.user_id WHERE i.issuer = $1 AND i.subject = $2', [claims.issuer, claims.subject]);
  if (known.rows[0]) {
    if (known.rows[0].status !== 'active') throw problem.invalidCredentials();
    const userId = known.rows[0].user_id;
    const out = await withTx(ctx.db, async (tx) => {
      const u = await lockUser(tx, userId);
      if (u?.status !== 'active') return 'gone' as const;
      if (!allows(u.sign_in_mode, 'oidc_login')) return 'mode' as const;
      if (!(await tx.query('SELECT 1 FROM oidc_identities WHERE issuer = $1 AND subject = $2 AND user_id = $3', [claims.issuer, claims.subject, userId])).rowCount) return 'gone' as const;
      const session = await createSession(ctx, userId, 'active', meta, 'oidc_login', tx);
      await audit(tx, userId, 'login.succeeded', userId, { method: 'oidc', issuer: claims.issuer }, ctx.now());
      return session;
    });
    if (out === 'mode') {
      await audit(ctx.db, null, 'login.failed', userId, { method: 'oidc', reason: 'sign_in_mode' }, ctx.now());
      throw methodNotAllowed();
    }
    if (out === 'gone') throw problem.invalidCredentials();
    await captureProviderPicture(ctx, claims, userId);
    return { kind: 'login', signIn: { session: out, userId, mfaRequired: false } };
  }
  // Unknown identity: create an account only from a verified email, never merge into an existing one.
  if (!claims.email || !claims.emailVerified) throw new HttpProblem(403, 'oidc_email_unverified', 'The identity provider did not supply a verified email address');
  const userId = await withTx(ctx.db, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock($1)', [BOOTSTRAP_LOCK]);
    const first = (await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM users')).rows[0]!.n === 0;
    if (!first && ctx.config.registration === 'closed') throw new HttpProblem(403, 'registration_closed', 'Registration is closed on this instance');
    // Bootstrap through the identity provider honours the setup token too: with a
    // public provider, anyone with an account there could otherwise become admin.
    if (first && ctx.config.setupToken !== null && ch.data.setup !== true) throw new HttpProblem(403, 'setup_token_required', 'A valid setup token is required to create the first account');
    if ((await tx.query("SELECT 1 FROM users WHERE email = $1 AND status <> 'deleted'", [claims.email])).rowCount) {
      throw new HttpProblem(409, 'oidc_link_required', 'An account with this email exists; sign in and link the identity from your account settings');
    }
    const id = uuidv7();
    await tx.query('INSERT INTO users (id, email, display_name, instance_role, email_verified_at, created_at) VALUES ($1,$2,$3,$4,$5,$5)',
      [id, claims.email, (claims.displayName ?? '').trim().slice(0, 80), first ? 'admin' : 'user', ctx.now()]);
    await tx.query('INSERT INTO oidc_identities (id, user_id, issuer, subject, email, created_at) VALUES ($1,$2,$3,$4,$5,$6)', [uuidv7(), id, claims.issuer, claims.subject, claims.email, ctx.now()]);
    await applySignupUnits(tx, id, first, parseUnits(ch.data.units ?? {}, 'units', false));
    await audit(tx, id, 'account.registered', id, { via: 'oidc', bootstrap_admin: first }, ctx.now());
    return id;
  });
  const session = await createSession(ctx, userId, 'active', meta, 'oidc_login');
  await captureProviderPicture(ctx, claims, userId);
  return { kind: 'login', signIn: { session, userId, mfaRequired: false } };
}

export const unlink = (ctx: AuthContext, p: SessionPrincipal, id: Id) =>
  removeGuarded(ctx, p, async (tx) => {
    const removed = (await tx.query('DELETE FROM oidc_identities WHERE id = $1 AND user_id = $2', [id, p.userId])).rowCount ?? 0;
    if (removed) await afterIdentityUnlinked(ctx, tx, p.userId);
    return removed;
  }, 'credential.oidc_unlinked', { identity: id });
