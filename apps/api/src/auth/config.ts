// Instance policy and operator configuration for authentication.
import { createHash } from 'node:crypto';
import { trustFromList, type IpTrust } from '../http/ip.ts';

export interface OidcConfig { issuer: string; clientId: string; clientSecret: string; redirectUri: string }

export interface AuthConfig {
  /** Public origin, e.g. https://driveloom.example. Used for WebAuthn and Origin checks. */
  publicOrigin: string;
  /** WebAuthn relying party id (a registrable suffix of the origin's host). Stable once passkeys exist. */
  rpId: string;
  rpName: string;
  secureCookies: boolean;
  /** 'open' allows self-registration; 'oidc' only through the identity provider (password sign-up behaves as closed); 'closed' only the bootstrap first user. */
  registration: 'open' | 'closed' | 'oidc';
  passwordEnabled: boolean;
  /** Takes effect only when SMTP is configured; config loading fails otherwise. */
  requireEmailVerification: boolean;
  /** After a correct password, email a one-time code unless the account has an authenticator app. Needs SMTP. */
  emailSignInCodes: boolean;
  oidc: OidcConfig | null;
  /** Extra hosts, besides the identity provider's own origin, that its profile pictures may be fetched from. */
  avatarHosts: readonly string[];
  /** Sign-in button label from the environment; wins over the saved setting. */
  oidcButtonText: string | null;
  /**
   * When set, the bootstrap registration (first account, which becomes the
   * administrator) must present this token. Unset keeps first-come bootstrap.
   */
  setupToken: string | null;
  /** 32-byte key for TOTP secrets at rest and code HMACs. */
  secretKey: Buffer;
  ipTrust: IpTrust;
  sessionTtlMs: number;
  sessionIdleMs: number;
  pendingTtlMs: number;
  reauthWindowMs: number;
  codeTtlMs: number;
  maxCodeAttempts: number;
  minPasswordLength: number;
}

export function defaultConfig(over: Partial<AuthConfig> & Pick<AuthConfig, 'publicOrigin' | 'secretKey'>): AuthConfig {
  const host = new URL(over.publicOrigin).hostname;
  return {
    rpId: host,
    rpName: 'DriveLoom',
    secureCookies: over.publicOrigin.startsWith('https:'),
    registration: 'closed',
    passwordEnabled: true,
    requireEmailVerification: false,
    emailSignInCodes: false,
    oidc: null,
    avatarHosts: [],
    oidcButtonText: null,
    setupToken: null,
    ipTrust: trustFromList([]),
    sessionTtlMs: 30 * 86_400_000,
    sessionIdleMs: 7 * 86_400_000,
    pendingTtlMs: 10 * 60_000,
    reauthWindowMs: 10 * 60_000,
    codeTtlMs: 15 * 60_000,
    maxCodeAttempts: 5,
    minPasswordLength: 12,
    ...over,
  };
}

/** Load from environment. Throws on inconsistent policy so misconfiguration fails at startup. */
export function secretKeyFromEnv(env: Record<string, string | undefined>): Buffer {
  const secret = env['DRIVELOOM_SECRET_KEY'];
  if (!secret || secret.length < 32) throw new Error('DRIVELOOM_SECRET_KEY must be at least 32 characters');
  return createHash('sha256').update(secret).digest();
}
export function smtpFromEnv(env: Record<string, string | undefined>): { url: string; from: string } | null {
  return env['DRIVELOOM_SMTP_URL'] && env['DRIVELOOM_SMTP_FROM'] ? { url: env['DRIVELOOM_SMTP_URL'], from: env['DRIVELOOM_SMTP_FROM'] } : null;
}
export function oidcFromEnv(env: Record<string, string | undefined>, origin: string): OidcConfig | null {
  const issuer = env['DRIVELOOM_OIDC_ISSUER'];
  return issuer ? { issuer, clientId: need(env, 'DRIVELOOM_OIDC_CLIENT_ID'), clientSecret: need(env, 'DRIVELOOM_OIDC_CLIENT_SECRET'), redirectUri: `${origin}/v1/auth/oidc/callback` } : null;
}

/** DRIVELOOM_AVATAR_HOSTS: comma-separated exact hostnames, no scheme, port or wildcard. */
export function avatarHostsFromEnv(env: Record<string, string | undefined>): string[] {
  const hosts = (env['DRIVELOOM_AVATAR_HOSTS'] ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  const label = '[a-z0-9]([a-z0-9-]*[a-z0-9])?';
  const bad = hosts.find((h) => !new RegExp(`^${label}(\\.${label})*$`).test(h));
  if (bad !== undefined) throw new Error(`DRIVELOOM_AVATAR_HOSTS must list host names only, such as cdn.example.com (found "${bad}")`);
  return hosts;
}

export const BUTTON_TEXT_MAX = 60;
export function oidcButtonTextFromEnv(env: Record<string, string | undefined>): string | null {
  const t = env['DRIVELOOM_OIDC_BUTTON_TEXT'] ?? '';
  if (t.trim().length > BUTTON_TEXT_MAX || /[\u0000-\u001f\u007f]/.test(t)) throw new Error(`DRIVELOOM_OIDC_BUTTON_TEXT must be at most ${BUTTON_TEXT_MAX} characters with no control characters`);
  return t.trim() || null;
}

/**
 * `smtpConfigured` / `oidcConfigured` say whether a mailer / provider exists
 * from any source (environment or the administrator's saved settings).
 */
export function configFromEnv(env: Record<string, string | undefined>, smtpConfigured: boolean, oidcConfigured = false): AuthConfig {
  const origin = env['DRIVELOOM_PUBLIC_ORIGIN'];
  if (!origin) throw new Error('DRIVELOOM_PUBLIC_ORIGIN is required');
  const u = new URL(origin);
  if (u.origin !== origin) throw new Error('DRIVELOOM_PUBLIC_ORIGIN must be an origin with no path or trailing slash');
  const secretKey = secretKeyFromEnv(env);
  const requireEmailVerification = env['DRIVELOOM_REQUIRE_EMAIL_VERIFICATION'] === '1';
  if (requireEmailVerification && !smtpConfigured) throw new Error('DRIVELOOM_REQUIRE_EMAIL_VERIFICATION=1 needs SMTP (DRIVELOOM_SMTP_URL and DRIVELOOM_SMTP_FROM)');
  const emailSignInCodes = env['DRIVELOOM_EMAIL_SIGN_IN_CODES'] === '1';
  if (emailSignInCodes && !smtpConfigured) throw new Error('DRIVELOOM_EMAIL_SIGN_IN_CODES=1 needs SMTP (DRIVELOOM_SMTP_URL and DRIVELOOM_SMTP_FROM)');
  const r = env['DRIVELOOM_REGISTRATION'];
  const registration = r === 'open' || r === 'oidc' ? r : 'closed';
  const oidc = oidcFromEnv(env, origin);
  const passwordEnabled = env['DRIVELOOM_PASSWORD_LOGIN'] !== '0';
  if (!passwordEnabled && !oidc && !oidcConfigured) throw new Error('password login disabled without OIDC leaves no primary sign-in method (passkeys alone cannot bootstrap)');
  return defaultConfig({
    publicOrigin: origin,
    rpId: env['DRIVELOOM_RP_ID'] ?? u.hostname,
    secretKey,
    registration,
    requireEmailVerification,
    emailSignInCodes,
    passwordEnabled,
    oidc,
    avatarHosts: avatarHostsFromEnv(env),
    oidcButtonText: oidcButtonTextFromEnv(env),
    setupToken: setupToken(env),
    secureCookies: u.protocol === 'https:',
    ipTrust: trustFromList((env['DRIVELOOM_TRUSTED_PROXIES'] ?? '').split(',').map((s) => s.trim()).filter(Boolean)),
  });
}
function setupToken(env: Record<string, string | undefined>): string | null {
  const t = env['DRIVELOOM_SETUP_TOKEN'];
  if (!t) return null;
  if (t.length < 16) throw new Error('DRIVELOOM_SETUP_TOKEN must be at least 16 characters');
  return t;
}
function need(env: Record<string, string | undefined>, k: string): string {
  const v = env[k];
  if (!v) throw new Error(`${k} is required when OIDC is configured`);
  return v;
}
