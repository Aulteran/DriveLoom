// Operator recovery without email. Both commands are audited and revoke all sessions.
//   reset-password <email>   new password from DRIVELOOM_NEW_PASSWORD; the account may use any sign-in method again
//   reset-mode <email>       let a passwordless account use any sign-in method again; no password is set
import pg from 'pg';
import { adminResetPassword, operatorResetMode } from '../src/auth/accounts.ts';
import { defaultConfig } from '../src/auth/config.ts';

const [cmd, email] = process.argv.slice(2);
const pw = process.env['DRIVELOOM_NEW_PASSWORD'];
if (!email || !(cmd === 'reset-mode' || (cmd === 'reset-password' && pw))) {
  console.error('usage: DRIVELOOM_NEW_PASSWORD=... node scripts/auth-admin.ts reset-password <email>\n       node scripts/auth-admin.ts reset-mode <email>');
  process.exit(2);
}
const pool = new pg.Pool({ connectionString: process.env['DATABASE_URL'] });
const config = defaultConfig({ publicOrigin: 'http://localhost', secretKey: Buffer.alloc(32) });
const ctx = { db: pool, config, mailer: null, oidc: null, now: () => new Date() };
if (cmd === 'reset-mode') {
  await operatorResetMode(ctx, email);
  console.log('sign-in mode reset to any; all sessions revoked');
} else {
  await adminResetPassword(ctx, email, pw!);
  console.log('password reset; all sessions revoked');
}
await pool.end();
