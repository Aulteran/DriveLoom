// Per-account sign-in modes. Every change to what an account may sign in with,
// and every session or password that depends on it, is decided under the user
// row lock (`lockUser`), so a mode switch and a sign-in cannot pass each other.
// Lock order: the admin advisory lock, then the user row, then child rows.
// Slow work (scrypt, WebAuthn, the OIDC exchange, mail) stays outside the lock.
import { withTx, type Tx } from '../db.ts';
import { HttpProblem } from '../http/problem.ts';
import type { Id } from '../types.ts';
import type { SessionPrincipal } from '../identity.ts';
import { audit, problem, rateLimit, sameIssuer, type AuthContext } from './context.ts';
import { revokeAll, touchReauth, type AuthMethod } from './sessions.ts';

export const SIGN_IN_MODES = ['any', 'passkey', 'oidc', 'passkey_or_oidc'] as const;
export type SignInMode = (typeof SIGN_IN_MODES)[number];
const TEN_MIN = 10 * 60_000;

/** Whether an account in `mode` accepts this kind of credential. An authenticator code goes with the password. */
export function allows(mode: SignInMode, method: AuthMethod): boolean {
  if (mode === 'any') return true;
  if (method === 'passkey') return mode !== 'oidc';
  if (method === 'oidc' || method === 'oidc_login') return mode !== 'passkey';
  return false;
}

export const methodNotAllowed = () => new HttpProblem(403, 'sign_in_method_not_allowed', 'This account does not allow that sign-in method');

/** Lock the user row until the transaction ends and return what the decision depends on. */
export async function lockUser(tx: Tx, userId: Id): Promise<{ sign_in_mode: SignInMode; status: string } | undefined> {
  return (await tx.query<{ sign_in_mode: SignInMode; status: string }>('SELECT sign_in_mode, status FROM users WHERE id = $1 FOR NO KEY UPDATE', [userId])).rows[0];
}

export async function signInModeOf(ctx: AuthContext, userId: Id): Promise<SignInMode> {
  return (await ctx.db.query<{ sign_in_mode: SignInMode }>('SELECT sign_in_mode FROM users WHERE id = $1', [userId])).rows[0]!.sign_in_mode;
}

/** The issuer in force; null when none is known (then every linked identity counts). */
export const currentIssuer = (ctx: AuthContext): string | null => ctx.integrations?.oidcIssuer ?? ctx.config.oidc?.issuer ?? null;

export async function passkeyCount(q: Pick<Tx, 'query'>, userId: Id): Promise<number> {
  return (await q.query<{ n: number }>('SELECT count(*)::int AS n FROM passkeys WHERE user_id = $1', [userId])).rows[0]!.n;
}

/** Linked identities that belong to the current issuer. */
export async function identityCount(ctx: AuthContext, q: Pick<Tx, 'query'>, userId: Id): Promise<number> {
  const { rows } = await q.query<{ issuer: string }>('SELECT issuer FROM oidc_identities WHERE user_id = $1', [userId]);
  const issuer = currentIssuer(ctx);
  return rows.filter((r) => issuer === null || sameIssuer(r.issuer, issuer)).length;
}

/** Kill what could still finish an older sign-in: recovery and sign-in codes and open ceremonies. */
export async function consumePending(ctx: AuthContext, q: Pick<Tx, 'query'>, userId: Id): Promise<void> {
  await q.query("UPDATE one_time_codes SET consumed_at = $2 WHERE user_id = $1 AND purpose IN ('recover_account', 'sign_in') AND consumed_at IS NULL", [userId, ctx.now()]);
  await q.query('UPDATE auth_challenges SET consumed_at = $2 WHERE user_id = $1 AND consumed_at IS NULL', [userId, ctx.now()]);
}

/** Record a refused re-authentication (outside any transaction) and throw. */
export async function reauthFailed(ctx: AuthContext, userId: Id, method: AuthMethod, error: HttpProblem): Promise<never> {
  await audit(ctx.db, userId, 'reauth.failed', userId, { method }, ctx.now());
  throw error;
}

/**
 * Mark the session as freshly authenticated by `method`, provided the account
 * still allows it, the credential that was just proven still exists and the
 * session is still live. Returns false otherwise, changing nothing.
 */
export function confirmSession(ctx: AuthContext, p: SessionPrincipal, method: AuthMethod, credentialStillValid: (tx: Tx) => Promise<boolean>): Promise<boolean> {
  return withTx(ctx.db, async (tx) => {
    const u = await lockUser(tx, p.userId);
    if (u?.status !== 'active' || !allows(u.sign_in_mode, method) || !(await credentialStillValid(tx))) return false;
    return touchReauth(ctx, p.sessionId, method, tx);
  });
}

export interface ModeChange { signInMode: SignInMode; passwordRemoved: boolean; sessionsRevoked: number }

/**
 * The owner switches their own mode. Leaving the password behind needs a
 * recent confirmation with the very kind of credential that will remain, which
 * proves it works before the password is deleted.
 */
export async function changeSignInMode(ctx: AuthContext, p: SessionPrincipal, raw: unknown): Promise<ModeChange> {
  const mode = SIGN_IN_MODES.find((m) => m === raw);
  if (!mode) throw problem.invalidInput(`mode must be one of ${SIGN_IN_MODES.join(', ')}`);
  await rateLimit(ctx, `signinmode:acct:${p.userId}`, 10, TEN_MIN);
  let from: SignInMode | undefined;
  try {
    return await withTx(ctx.db, async (tx) => {
      const u = await lockUser(tx, p.userId);
      if (u?.status !== 'active') throw new HttpProblem(403, 'forbidden', 'Forbidden');
      from = u.sign_in_mode;
      if (from === mode) return { signInMode: mode, passwordRemoved: false, sessionsRevoked: 0 };
      const stale = () => new HttpProblem(403, 'reauth_required', 'Recent authentication required');
      // The session row, not the request principal: this is the state as of the lock.
      const s = (await tx.query<{ authenticated_at: Date; auth_method: AuthMethod | null }>(
        'SELECT authenticated_at, auth_method FROM sessions WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL', [p.sessionId, p.userId])).rows[0];
      if (!s || ctx.now().getTime() - s.authenticated_at.getTime() > ctx.config.reauthWindowMs) throw stale();
      let passwordRemoved = false, sessionsRevoked = 0;
      if (mode !== 'any') {
        // An ordinary OIDC sign-in ('oidc_login') may be silent at the provider, so it proves nothing here.
        const proof = s.auth_method === 'passkey' || s.auth_method === 'oidc' ? s.auth_method : null;
        if (!proof || !allows(mode, proof)) throw stale();
        const have = { passkey: (await passkeyCount(tx, p.userId)) > 0, oidc: !!ctx.oidc && (await identityCount(ctx, tx, p.userId)) > 0 };
        if (!(mode === 'passkey_or_oidc' ? have.passkey || have.oidc : have[mode])) throw new HttpProblem(409, 'credential_required', 'Add that sign-in method before switching to it');
        if (!have[proof]) throw stale(); // what was proven has been removed since
        passwordRemoved = !!(await tx.query('DELETE FROM password_credentials WHERE user_id = $1', [p.userId])).rowCount;
        sessionsRevoked = await revokeAll(ctx, p.userId, p.sessionId, 'sign_in_mode_changed', tx);
      }
      await consumePending(ctx, tx, p.userId);
      await tx.query('UPDATE users SET sign_in_mode = $2 WHERE id = $1', [p.userId, mode]);
      await audit(tx, p.userId, 'account.sign_in_mode_changed', p.userId, { from, to: mode, password_removed: passwordRemoved }, ctx.now());
      return { signInMode: mode, passwordRemoved, sessionsRevoked };
    });
  } catch (e) {
    if (e instanceof HttpProblem && (e.code === 'reauth_required' || e.code === 'credential_required')) {
      await audit(ctx.db, p.userId, 'account.sign_in_mode_refused', p.userId, { from, to: mode, reason: e.code }, ctx.now());
    }
    throw e;
  }
}

/**
 * Put an account back to `any` and end every session, for an administrator or
 * the operator. No password is set and API keys are left alone. The caller
 * holds the user row lock and writes the audit event.
 */
export async function resetSignInMode(ctx: AuthContext, tx: Tx, userId: Id, reason: string): Promise<void> {
  await tx.query("UPDATE users SET sign_in_mode = 'any' WHERE id = $1", [userId]);
  await revokeAll(ctx, userId, null, reason, tx);
  await consumePending(ctx, tx, userId);
}
