-- 0021 passwordless sign-in modes: which methods each account allows, how each session last proved itself,
-- and a challenge kind for passkey re-authentication.
ALTER TABLE users ADD COLUMN sign_in_mode text NOT NULL DEFAULT 'any'
  CHECK (sign_in_mode IN ('any', 'passkey', 'oidc', 'passkey_or_oidc'));
-- NULL for sessions made before this migration: they never prove a passwordless credential.
ALTER TABLE sessions ADD COLUMN auth_method text
  CHECK (auth_method IN ('password', 'totp', 'passkey', 'oidc', 'oidc_login'));
ALTER TABLE auth_challenges DROP CONSTRAINT auth_challenges_kind_check;
ALTER TABLE auth_challenges ADD CONSTRAINT auth_challenges_kind_check
  CHECK (kind IN ('webauthn_register', 'webauthn_login', 'webauthn_reauth', 'oidc'));
