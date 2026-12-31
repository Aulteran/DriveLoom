// Profile pictures: the person's choice (initials, an upload, Gravatar or their
// identity provider's picture) and keeping the fetched ones current. Outbound
// requests happen only for Gravatar and provider pictures the person chose, and
// never while a transaction or row lock is held. Viewers only read the database.
import { createHash } from 'node:crypto';
import { auditAs } from '../audit.ts';
import { rateLimit, sameIssuer, type AuthContext, type OidcClaims } from '../auth/context.ts';
import { withTx, type Tx } from '../db.ts';
import { HttpProblem } from '../http/problem.ts';
import type { SessionPrincipal } from '../identity.ts';
import type { Id } from '../types.ts';
import { stripImageMetadata } from '../vehicles/image-metadata.ts';
import { sniffImage } from '../vehicles/images.ts';
import { imageDimensions } from './dimensions.ts';
import { createAvatarFetch, MAX_FETCH_BYTES } from './fetch.ts';
import { visibleWhere, viewerParams } from './visibility.ts';

export type AvatarSource = 'upload' | 'gravatar' | 'provider';
export type AvatarChoice = 'none' | 'gravatar' | 'provider';
export interface AvatarSummary { source: AvatarSource | 'none'; version: string | null; providerAvailable: boolean; checkedAt: string | null }

export const MAX_DIMENSION = 2048;
export const REFRESH_MS = 24 * 3_600_000;
export const RETRY_MS = 6 * 3_600_000;
export const SWEEP_INTERVAL_MS = 3_600_000;
export const SWEEP_BATCH = 20;
export const MAX_CONCURRENT_FETCHES = 2;

type Q = Pick<Tx, 'query'>;
interface Picture { data: Buffer; type: string; version: string }
/** `none`: there is no picture there. `failed`: it could not be told, so what is stored stays. */
type Outcome = { kind: 'ok'; picture: Picture } | { kind: 'none' } | { kind: 'failed' };
interface Target { url: string; privateAllowed: boolean }

// ---------- images ----------
/** The image as it is stored (checked and without metadata), or why it is refused. */
export function preparePicture(data: Buffer): Picture | string {
  const type = sniffImage(data);
  if (!type) return 'The file is not a JPEG, PNG or WebP image.';
  const clean = stripImageMetadata(data, type);
  const size = clean && imageDimensions(clean, type);
  if (!clean || !size) return 'The image file is damaged.';
  if (size.width > MAX_DIMENSION || size.height > MAX_DIMENSION) return `The image must be at most ${MAX_DIMENSION} pixels on each side.`;
  return { data: clean, type, version: createHash('sha256').update(clean).digest('hex').slice(0, 16) };
}

// ---------- where to fetch from ----------
export const gravatarUrl = (email: string): string =>
  `https://gravatar.com/avatar/${createHash('sha256').update(email.trim().toLowerCase()).digest('hex')}?s=256&d=404&r=g`;

const isGravatarHost = (host: string) => host === 'gravatar.com' || host.endsWith('.gravatar.com');

/** A picture claim worth storing: an https URL of bounded length. */
export const pictureClaim = (v: unknown): string | null => (typeof v === 'string' && v.length <= 2048 && v.startsWith('https://') ? v : null);

/** The most recently seen provider picture, among identities of the provider in force. */
async function providerIdentity(ctx: AuthContext, q: Q, userId: Id): Promise<{ issuer: string; url: string } | null> {
  const { rows } = await q.query<{ issuer: string; picture_url: string }>(
    'SELECT issuer, picture_url FROM oidc_identities WHERE user_id = $1 AND picture_url IS NOT NULL ORDER BY picture_seen_at DESC NULLS LAST, id DESC', [userId]);
  const current = ctx.integrations?.oidcIssuer;
  const row = rows.find((r) => !ctx.integrations || (!!current && sameIssuer(r.issuer, current)));
  return row ? { issuer: row.issuer, url: row.picture_url } : null;
}

/**
 * Whether a provider picture URL may be fetched. The issuer's own origin is trusted (and may be on a private
 * network); any other host must be listed by the operator. Gravatar is never reached this way: asking it about
 * someone is their own choice, made by choosing Gravatar.
 */
function providerTarget(ctx: AuthContext, issuer: string, url: string): Target | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.username || u.password || isGravatarHost(u.hostname.replace(/\.$/, ''))) return null;
    if (u.origin === new URL(issuer).origin) return { url: u.href, privateAllowed: true };
    return ctx.config.avatarHosts.includes(u.hostname) ? { url: u.href, privateAllowed: false } : null;
  } catch {
    return null;
  }
}

// ---------- fetching ----------
const defaultFetch = createAvatarFetch();
let active = 0;
const waiting: (() => void)[] = [];
/** At most MAX_CONCURRENT_FETCHES outbound requests at a time in this process. */
async function limited<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= MAX_CONCURRENT_FETCHES) await new Promise<void>((r) => waiting.push(r)); // the slot is handed over
  else active++;
  try { return await fn(); } finally {
    const next = waiting.shift();
    if (next) next(); else active--;
  }
}

async function download(ctx: AuthContext, target: Target | null): Promise<Outcome> {
  if (!target) return { kind: 'failed' };
  try {
    const res = await limited(() => (ctx.avatarFetch ?? defaultFetch)(target.url, { privateAllowed: target.privateAllowed }));
    if (res.status === 404) return { kind: 'none' };
    if (res.status !== 200 || res.body.length > MAX_FETCH_BYTES) return { kind: 'failed' };
    const picture = preparePicture(res.body);
    return typeof picture === 'string' ? { kind: 'failed' } : { kind: 'ok', picture };
  } catch {
    return { kind: 'failed' };
  }
}

// ---------- storage ----------
const lockOwner = async (tx: Tx, userId: Id) =>
  (await tx.query<{ status: string; avatar_seq: number }>('SELECT status, avatar_seq FROM users WHERE id = $1 FOR UPDATE', [userId])).rows[0];
/** Marks a new choice (or unlink): fetches started before it are discarded. */
const nextChoice = async (q: Q, userId: Id) =>
  (await q.query<{ avatar_seq: number }>('UPDATE users SET avatar_seq = avatar_seq + 1 WHERE id = $1 RETURNING avatar_seq', [userId])).rows[0]!.avatar_seq;
const storedRow = async (q: Q, userId: Id) =>
  (await q.query<{ source: AvatarSource; changed_at: Date; next_check_at: Date | null }>('SELECT source, changed_at, next_check_at FROM user_avatars WHERE user_id = $1', [userId])).rows[0];

async function upsert(q: Q, userId: Id, source: AvatarSource, picture: Picture | null, now: Date, checked: boolean): Promise<void> {
  await q.query(
    `INSERT INTO user_avatars (user_id, source, content_type, data, version, changed_at, checked_at, next_check_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (user_id) DO UPDATE SET source = $2, content_type = $3, data = $4, version = $5, changed_at = $6, checked_at = $7, next_check_at = $8`,
    [userId, source, picture?.type ?? null, picture?.data ?? null, picture?.version ?? null, now, checked ? now : null, checked ? new Date(now.getTime() + REFRESH_MS) : null]);
}

export async function avatarSummary(ctx: AuthContext, userId: Id): Promise<AvatarSummary> {
  const { rows } = await ctx.db.query<{ source: AvatarSource; version: string | null; checked_at: Date | null }>('SELECT source, version, checked_at FROM user_avatars WHERE user_id = $1', [userId]);
  const r = rows[0];
  return { source: r?.source ?? 'none', version: r?.version ?? null, providerAvailable: !!(await providerIdentity(ctx, ctx.db, userId)), checkedAt: r?.checked_at?.toISOString() ?? null };
}

export async function viewAvatar(ctx: AuthContext, p: SessionPrincipal, userId: Id): Promise<{ contentType: string; data: Buffer } | null> {
  const { rows } = await ctx.db.query<{ content_type: string; data: Buffer }>(
    `SELECT a.content_type, a.data FROM user_avatars a JOIN users s ON s.id = a.user_id WHERE a.user_id = $1 AND ${visibleWhere('$2', '$3')}`, [userId, ...viewerParams(p)]);
  return rows[0] ? { contentType: rows[0].content_type, data: rows[0].data } : null;
}

// ---------- the person's choice ----------
const superseded = () => new HttpProblem(409, 'avatar_changed', 'Your picture settings changed while this was in progress; try again');

export async function uploadAvatar(ctx: AuthContext, p: SessionPrincipal, data: Buffer): Promise<AvatarSummary> {
  await rateLimit(ctx, `avatar:image:${p.userId}`, 30, 3_600_000);
  const picture = preparePicture(data);
  if (typeof picture === 'string') throw new HttpProblem(422, 'validation_failed', 'Validation failed', picture);
  await withTx(ctx.db, async (tx) => {
    if ((await lockOwner(tx, p.userId))?.status !== 'active') throw superseded();
    await nextChoice(tx, p.userId);
    await upsert(tx, p.userId, 'upload', picture, ctx.now(), false);
    await auditAs(tx, p, { action: 'account.avatar_uploaded', subjectType: 'user', subjectId: p.userId, at: ctx.now() });
  });
  return avatarSummary(ctx, p.userId);
}

const sourceChanged = (tx: Tx, ctx: AuthContext, p: SessionPrincipal, from: string, to: string) =>
  auditAs(tx, p, { action: 'account.avatar_source_changed', subjectType: 'user', subjectId: p.userId, details: { from, to }, at: ctx.now() });

export async function chooseAvatar(ctx: AuthContext, p: SessionPrincipal, choice: AvatarChoice): Promise<AvatarSummary> {
  // Opting out needs no outbound service and is never rate limited.
  if (choice === 'none') {
    await withTx(ctx.db, async (tx) => {
      await lockOwner(tx, p.userId);
      await nextChoice(tx, p.userId);
      const gone = await tx.query<{ source: AvatarSource }>('DELETE FROM user_avatars WHERE user_id = $1 RETURNING source', [p.userId]);
      if (gone.rows[0]) await sourceChanged(tx, ctx, p, gone.rows[0].source, 'none');
    });
    return avatarSummary(ctx, p.userId);
  }
  await rateLimit(ctx, `avatar:source:${p.userId}`, 10, 600_000);
  const identity = choice === 'provider' ? await providerIdentity(ctx, ctx.db, p.userId) : null;
  if (choice === 'provider' && !identity) throw new HttpProblem(409, 'avatar_unavailable', 'Your sign-in provider has not supplied a picture');
  const target = identity
    ? providerTarget(ctx, identity.issuer, identity.url)
    : { url: gravatarUrl((await ctx.db.query<{ email: string }>('SELECT email FROM users WHERE id = $1', [p.userId])).rows[0]!.email), privateAllowed: false };
  const seq = await nextChoice(ctx.db, p.userId);
  const outcome = await download(ctx, target);
  if (outcome.kind === 'failed') throw new HttpProblem(502, 'avatar_fetch_failed', 'The picture could not be fetched; nothing was changed');
  await withTx(ctx.db, async (tx) => {
    const owner = await lockOwner(tx, p.userId);
    if (owner?.status !== 'active' || owner.avatar_seq !== seq) throw superseded();
    if (identity && (await providerIdentity(ctx, tx, p.userId))?.url !== identity.url) throw superseded();
    const from = (await storedRow(tx, p.userId))?.source ?? 'none';
    await upsert(tx, p.userId, choice, outcome.kind === 'ok' ? outcome.picture : null, ctx.now(), true);
    if (from !== choice) await sourceChanged(tx, ctx, p, from, choice);
  });
  return avatarSummary(ctx, p.userId);
}

// ---------- keeping fetched pictures current ----------
/** Fetch one person's Gravatar or provider picture again. A change they make meanwhile wins. */
export async function refreshAvatar(ctx: AuthContext, userId: Id): Promise<void> {
  const { rows } = await ctx.db.query<{ source: 'gravatar' | 'provider'; changed_at: Date; avatar_seq: number; email: string }>(
    `SELECT a.source, a.changed_at, u.avatar_seq, u.email FROM user_avatars a JOIN users u ON u.id = a.user_id
      WHERE a.user_id = $1 AND a.source <> 'upload' AND u.status = 'active'`, [userId]);
  const row = rows[0];
  if (!row) return;
  const identity = row.source === 'provider' ? await providerIdentity(ctx, ctx.db, userId) : null;
  const outcome: Outcome = row.source === 'gravatar' ? await download(ctx, { url: gravatarUrl(row.email), privateAllowed: false })
    : identity ? await download(ctx, providerTarget(ctx, identity.issuer, identity.url))
      // No URL at all means no picture. URLs of a provider that is no longer in force are not asked, and what is stored stays.
      : (await ctx.db.query('SELECT 1 FROM oidc_identities WHERE user_id = $1 AND picture_url IS NOT NULL LIMIT 1', [userId])).rowCount ? { kind: 'failed' } : { kind: 'none' };
  await withTx(ctx.db, async (tx) => {
    const owner = await lockOwner(tx, userId);
    if (owner?.status !== 'active' || owner.avatar_seq !== row.avatar_seq) return;
    if (row.source === 'provider' && (await providerIdentity(ctx, tx, userId))?.url !== identity?.url) return;
    const now = ctx.now();
    const where = 'WHERE user_id = $1 AND source = $2 AND changed_at = $3';
    const key = [userId, row.source, row.changed_at];
    if (outcome.kind === 'failed') {
      await tx.query(`UPDATE user_avatars SET next_check_at = $4 ${where}`, [...key, new Date(now.getTime() + RETRY_MS)]);
      return;
    }
    const picture = outcome.kind === 'ok' ? outcome.picture : null;
    await tx.query(`UPDATE user_avatars SET content_type = $4, data = $5, version = $6, checked_at = $7, next_check_at = $8 ${where}`,
      [...key, picture?.type ?? null, picture?.data ?? null, picture?.version ?? null, now, new Date(now.getTime() + REFRESH_MS)]);
  });
}

/**
 * Refresh up to `limit` due pictures, one at a time. Each is claimed by moving its next check to the
 * retry time in a single statement (skipping rows another instance holds), so two instances never
 * fetch the same one and a crash only delays it. Returns how many were claimed.
 */
export async function sweepAvatars(ctx: AuthContext, limit: number = SWEEP_BATCH): Promise<number> {
  let n = 0;
  for (; n < limit; n++) {
    const now = ctx.now();
    const { rows } = await ctx.db.query<{ user_id: Id }>(
      `UPDATE user_avatars SET next_check_at = $2 WHERE user_id = (
         SELECT a.user_id FROM user_avatars a JOIN users u ON u.id = a.user_id
          WHERE a.source <> 'upload' AND a.next_check_at <= $1 AND u.status = 'active'
          ORDER BY a.next_check_at LIMIT 1 FOR UPDATE OF a SKIP LOCKED)
       RETURNING user_id`, [now, new Date(now.getTime() + RETRY_MS)]);
    if (!rows[0]) break;
    await refreshAvatar(ctx, rows[0].user_id).catch(() => console.error('a profile picture could not be refreshed'));
  }
  return n;
}

/** The hourly sweep, started by server.ts beside the notifier. */
export class AvatarSweeper {
  readonly #ctx: AuthContext;
  #timer: NodeJS.Timeout | null = null;
  #first: NodeJS.Timeout | null = null;
  #running: Promise<unknown> | null = null;
  constructor(ctx: AuthContext) { this.#ctx = ctx; }
  tick(): Promise<unknown> {
    return (this.#running ??= sweepAvatars(this.#ctx)
      .catch((e) => console.error('the profile picture sweep failed:', e instanceof Error ? e.message : e))
      .finally(() => { this.#running = null; }));
  }
  start(intervalMs: number = SWEEP_INTERVAL_MS, firstRunMs = 60_000): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => void this.tick(), intervalMs);
    this.#timer.unref();
    this.#first = setTimeout(() => void this.tick(), firstRunMs);
    this.#first.unref();
  }
  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    if (this.#first) clearTimeout(this.#first);
    this.#timer = this.#first = null;
    await this.#running;
    await avatarsIdle();
  }
}

const pending = new Set<Promise<unknown>>();
/** Resolves when the fetches started by sign-ins have finished. */
export async function avatarsIdle(): Promise<void> {
  while (pending.size) await Promise.all(pending);
}

// ---------- sign-in and unlink ----------
/**
 * Remember the picture a linked identity came with. Runs after the sign-in has committed, never
 * creates identities, never waits for a fetch and never fails the sign-in.
 */
export async function captureProviderPicture(ctx: AuthContext, claims: OidcClaims, userId: Id): Promise<void> {
  try {
    const url = pictureClaim(claims.picture);
    if (!url) return; // a missing claim keeps what was stored
    const before = (await providerIdentity(ctx, ctx.db, userId))?.url;
    const seen = await ctx.db.query('UPDATE oidc_identities SET picture_url = $4, picture_seen_at = $5 WHERE issuer = $1 AND subject = $2 AND user_id = $3',
      [claims.issuer, claims.subject, userId, url, ctx.now()]);
    const row = seen.rowCount ? await storedRow(ctx.db, userId) : undefined;
    if (row?.source !== 'provider') return;
    const changed = (await providerIdentity(ctx, ctx.db, userId))?.url !== before;
    if (!changed && row.next_check_at && row.next_check_at > ctx.now()) return;
    // Due from now, so the sweep picks it up if this process stops first.
    await ctx.db.query("UPDATE user_avatars SET next_check_at = $2 WHERE user_id = $1 AND source = 'provider'", [userId, ctx.now()]);
    const job: Promise<void> = refreshAvatar(ctx, userId)
      .catch(() => console.error('a profile picture could not be refreshed'))
      .finally(() => pending.delete(job));
    pending.add(job);
  } catch {
    console.error('the sign-in provider picture was not recorded');
  }
}

/** Inside the transaction that removed an identity: its picture must not stay. */
export async function afterIdentityUnlinked(ctx: AuthContext, tx: Tx, userId: Id): Promise<void> {
  if ((await storedRow(tx, userId))?.source !== 'provider') return;
  await nextChoice(tx, userId);
  if (!(await providerIdentity(ctx, tx, userId))) await tx.query('DELETE FROM user_avatars WHERE user_id = $1', [userId]);
  else await tx.query('UPDATE user_avatars SET content_type = NULL, data = NULL, version = NULL, next_check_at = $2 WHERE user_id = $1', [userId, ctx.now()]);
}
