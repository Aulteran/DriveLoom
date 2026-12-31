// Process entry point: `node src/server.ts`. Reads configuration from the
// environment, runs migrations, then serves the API under
// /v1 and the web client everywhere else on one origin.
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { migrate } from './migrate.ts';
import { configFromEnv, oidcButtonTextFromEnv, oidcFromEnv, secretKeyFromEnv, smtpFromEnv } from './auth/config.ts';
import { dummyHash } from './auth/crypto.ts';
import { Integrations } from './admin/integrations.ts';
import type { AuthContext } from './auth/context.ts';
import { createApplication, SERVER_VERSION } from './application.ts';
import { Notifier, SCHEDULER_INTERVAL_MS } from './service/notifications.ts';
import { AvatarSweeper } from './avatars/service.ts';

const env = process.env;
if (!env['DATABASE_URL']) { console.error('DATABASE_URL is required'); process.exit(2); }
const pool = new pg.Pool({ connectionString: env['DATABASE_URL'], max: Number(env['DATABASE_POOL_SIZE'] ?? 10) });
pool.on('error', (e) => console.error('idle database client error', e.message));
const origin = env['DRIVELOOM_PUBLIC_ORIGIN'];
if (!origin) throw new Error('DRIVELOOM_PUBLIC_ORIGIN is required');
// SMTP and OIDC come from the environment when set, otherwise from the administrator's saved settings.
const integrations = new Integrations(pool, secretKeyFromEnv(env), origin, { smtp: smtpFromEnv(env), oidc: oidcFromEnv(env, origin), oidcButtonText: oidcButtonTextFromEnv(env) });

let config!: ReturnType<typeof configFromEnv>;
// The database may still be starting (compose): retry the first connection for a while.
let c: pg.PoolClient | undefined;
for (let attempt = 1; !c; attempt++) {
  try { c = await pool.connect(); } catch (e) {
    if (attempt >= 30) throw e;
    console.log(`waiting for the database (${(e as Error).message})`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}
try {
  const applied = await migrate(c);
  if (applied.length) console.log(`applied migrations: ${applied.join(', ')}`);
  await c.query('INSERT INTO instance_meta (instance_id) SELECT gen_random_uuid() WHERE NOT EXISTS (SELECT 1 FROM instance_meta)');
  await integrations.load();
  config = configFromEnv(env, !!integrations.mailer, !!integrations.oidc);
  if (config.registration === 'oidc' && !integrations.oidc) console.warn('WARNING: DRIVELOOM_REGISTRATION=oidc but no identity provider is configured, so registration behaves as closed.');
  const users = (await c.query('SELECT 1 FROM users LIMIT 1')).rowCount;
  if (!users && !config.setupToken) console.warn('WARNING: no account exists yet. The first registration becomes the administrator. Register now, or set DRIVELOOM_SETUP_TOKEN if this instance is reachable by others.');
} finally { c.release(); }

await dummyHash(); // made now, so the first sign-in for an unknown address costs the same as any other
const ctx: AuthContext = { db: pool, config, integrations, get mailer() { return integrations.mailer; }, get oidc() { return integrations.oidc; }, now: () => new Date() };
const defaultWeb = fileURLToPath(new URL('../../web/', import.meta.url));
const webDir = env['DRIVELOOM_WEB_DIR'] ?? (existsSync(defaultWeb) ? defaultWeb : null);
// Maintenance reminder emails: evaluated every 15 minutes and after odometer
// changes. DRIVELOOM_DISABLE_SCHEDULER=1 (or NODE_ENV=test) turns the periodic run off.
const notifier = new Notifier({ db: pool, mailer: () => integrations.mailer, publicOrigin: config.publicOrigin });
const scheduler = env['DRIVELOOM_DISABLE_SCHEDULER'] !== '1' && env['NODE_ENV'] !== 'test';
// Gravatar and provider profile pictures are checked for changes hourly.
const avatars = new AvatarSweeper(ctx);
if (scheduler) { notifier.start(SCHEDULER_INTERVAL_MS); avatars.start(); }
const app = createApplication(ctx, { webDir, notifier });
const server = createServer((req, res) => void app(req, res));
server.requestTimeout = 60_000;
server.headersTimeout = 20_000;
const port = Number(env['PORT'] ?? 8080), host = env['HOST'] ?? '127.0.0.1';
server.listen(port, host, () => console.log(`driveloom ${SERVER_VERSION} listening on http://${host}:${port} (public origin ${config.publicOrigin}${webDir ? ', web client on' : ', API only'})`));

const stop = (signal: string) => {
  console.log(`${signal}: shutting down`);
  server.close(() => void Promise.all([notifier.stop(), avatars.stop()]).then(() => pool.end()).then(() => process.exit(0)));
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
