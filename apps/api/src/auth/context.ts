import type { Db } from '../db.ts';
import { HttpProblem } from '../http/problem.ts';
import { insertAudit } from '../audit-insert.ts';
import type { Id } from '../types.ts';
import type { AuthConfig } from './config.ts';
import type { Mailer } from './mailer.ts';
import { sha256Hex } from './crypto.ts';
import type { Integrations } from '../admin/integrations.ts';
import type { AvatarFetch } from '../avatars/fetch.ts';

export interface OidcClaims {
  issuer: string; subject: string; email: string | null; emailVerified: boolean;
  /** Seconds since the epoch at which the provider authenticated the user, when the ID token says so. */
  authTime?: number | null;
  /** `name`, else `preferred_username`, from the ID token. */
  displayName?: string | null;
  /** The `picture` claim, when it is an https URL of at most 2048 characters. */
  picture?: string | null;
}
/** Network-facing OIDC operations, injectable so tests need no identity provider. */
export interface OidcProvider {
  /** `reauth` asks the provider to authenticate the user again instead of reusing its own session. */
  authorizationUrl(a: { state: string; nonce: string; codeVerifier: string; reauth?: boolean }): Promise<string>;
  /** Must verify the ID token signature, issuer, audience, expiry and `nonce`, using PKCE. */
  /** Optional: fetch the provider's discovery document (the admin "test connection" button). */
  discover?(): Promise<{ issuer: string; authorizationEndpoint: string | null }>;
  exchange(a: { callbackUrl: string; state: string; nonce: string; codeVerifier: string }): Promise<OidcClaims>;
}

export interface AuthContext {
  readonly db: Db;
  readonly config: AuthConfig;
  readonly mailer: Mailer | null;
  readonly oidc: OidcProvider | null;
  /** Administrator-editable SMTP/OIDC settings. When present, `mailer` and `oidc` read from it live. */
  readonly integrations?: Integrations;
  /** Outbound fetch for profile pictures; injectable so tests never reach the network. */
  readonly avatarFetch?: AvatarFetch;
  readonly now: () => Date;
}

/** Issuers compare without a trailing slash, as providers differ on it. */
export const sameIssuer = (a: string, b: string): boolean => a.replace(/\/+$/, '') === b.replace(/\/+$/, '');

export const problem = {
  invalidCredentials: () => new HttpProblem(401, 'invalid_credentials', 'Invalid email or password'),
  rateLimited: (retryAfterSec: number) => new HttpProblem(429, 'rate_limited', 'Too many attempts', undefined, {}, { 'retry-after': String(retryAfterSec) }),
  invalidInput: (detail: string) => new HttpProblem(400, 'invalid_request', 'Invalid request', detail),
  invalidCode: () => new HttpProblem(400, 'invalid_code', 'Code is invalid or expired'),
};

/** Fixed-window limiter. Keys are hashed so raw emails/IPs are not stored. */
export async function rateLimit(ctx: AuthContext, key: string, limit: number, windowMs: number): Promise<void> {
  const t = ctx.now().getTime();
  const start = new Date(Math.floor(t / windowMs) * windowMs);
  const { rows } = await ctx.db.query<{ hits: number }>(
    `INSERT INTO rate_limits (key, window_start, hits) VALUES ($1,$2,1)
     ON CONFLICT (key, window_start) DO UPDATE SET hits = rate_limits.hits + 1 RETURNING hits`,
    [sha256Hex(key), start]);
  if (Math.random() < 0.01) await ctx.db.query('DELETE FROM rate_limits WHERE window_start < $1', [new Date(t - 24 * 3_600_000)]);
  if (rows[0]!.hits > limit) throw problem.rateLimited(Math.max(1, Math.ceil((start.getTime() + windowMs - t) / 1000)));
}

/** Account-level events with no principal behind them (sign-in, recovery, admin). Changes made by a principal use auditAs (../audit.ts). */
/** Account-level events with no principal behind them (sign-in, recovery, admin). Changes made by a principal use auditAs (../audit.ts). */
/**
 * Throws when the counter for `key` has already reached `limit` in the current window, without counting this call.
 * Used to refuse a client that has already failed too often before it is allowed another guess.
 */
export async function rateLimitPeek(ctx: AuthContext, key: string, limit: number, windowMs: number): Promise<void> {
  const t = ctx.now().getTime();
  const start = new Date(Math.floor(t / windowMs) * windowMs);
  const { rows } = await ctx.db.query<{ hits: number }>('SELECT hits FROM rate_limits WHERE key = $1 AND window_start = $2', [sha256Hex(key), start]);
  if ((rows[0]?.hits ?? 0) >= limit) throw problem.rateLimited(Math.max(1, Math.ceil((start.getTime() + windowMs - t) / 1000)));
}

export async function audit(db: Pick<Db, 'query'>, actor: Id | null, action: string, subjectId: Id | null, details: Record<string, unknown> = {}, at: Date = new Date()): Promise<void> {
  await insertAudit(db, { actor, action, subjectType: subjectId ? 'user' : null, subjectId, details, at });
}

export function normaliseEmail(raw: unknown): string {
  if (typeof raw !== 'string') throw problem.invalidInput('email must be a string');
  const e = raw.trim().toLowerCase();
  if (e.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw problem.invalidInput('email is not valid');
  return e;
}

export function checkPassword(ctx: AuthContext, raw: unknown): string {
  if (typeof raw !== 'string') throw problem.invalidInput('password must be a string');
  if (raw.length < ctx.config.minPasswordLength) throw problem.invalidInput(`password must be at least ${ctx.config.minPasswordLength} characters`);
  if (raw.length > 256) throw problem.invalidInput('password is too long');
  return raw;
}
