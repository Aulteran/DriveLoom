// Browser journeys for sign-in modes, on a desktop and on a phone: linking a
// provider, switching to each mode, confirming with a passkey or the provider,
// going back to passwords, an administrator's reset, the button label and
// provider-only registration. Passkeys come from Chromium's virtual
// authenticator, which needs a host name (not an IP address) as the origin.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium, type Page } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { createApplication } from '../../src/application.ts';
import { defaultConfig } from '../../src/auth/config.ts';
import { trustFromList } from '../../src/http/ip.ts';
import { Integrations, type IntegrationEnv } from '../../src/admin/integrations.ts';
import type { OidcClaims, OidcProvider } from '../../src/auth/context.ts';
import { createTestDb } from '../helpers/index.ts';

const skip = process.env['DATABASE_URL'] ? false : 'DATABASE_URL not set';
const WEB = fileURLToPath(new URL('../../../web/', import.meta.url));
const ADMIN = 'admin@example.test';
const PW = 'correct horse battery staple';
const ISSUER = 'https://idp.test';
const LABEL = 'Sign in with Pocket ID';
const VIEWPORTS = [
  { name: 'desktop', phone: false, options: { viewport: { width: 1280, height: 900 } } },
  { name: 'phone', phone: true, options: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
] as const;

test('sign-in modes in the browser', { skip, timeout: 420_000 }, async (t: TestContext) => {
  const db = (await createTestDb())!;
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const config = defaultConfig({ publicOrigin: base, secretKey: Buffer.alloc(32, 9), registration: 'open', secureCookies: false, ipTrust: trustFromList([]) });
  let skewMs = 0;
  const now = () => new Date(Date.now() + skewMs);

  // The provider sends the browser straight back; `claims` is who it says signed in.
  let claims: Partial<OidcClaims> & { subject: string; email: string } = { subject: 'nobody', email: 'nobody@idp.test' };
  let staleAuthTime = false;
  const provider: OidcProvider = {
    async discover() { return { issuer: ISSUER, authorizationEndpoint: `${ISSUER}/authorize` }; },
    async authorizationUrl({ state }) { return `${base}/v1/auth/oidc/callback?code=test&state=${state}`; },
    async exchange() {
      return { issuer: ISSUER, emailVerified: true, displayName: null, authTime: Math.floor(now().getTime() / 1000) - (staleAuthTime ? 3600 : 0), ...claims };
    },
  };
  const env: IntegrationEnv = { smtp: null, oidc: null };
  const integrations = new Integrations(db.pool, config.secretKey, base, env, { mailer: () => null as never, oidc: () => provider });
  await integrations.load();
  const deps = { db: db.pool, config, integrations, get mailer() { return integrations.mailer; }, get oidc() { return integrations.oidc; }, now };
  const handler = createApplication(deps, { webDir: WEB });
  server.on('request', (q, s) => void handler(q, s));

  const browser = await chromium.launch();
  const problems: string[] = [];
  const one = async <T>(sql: string, args: unknown[] = []) => (await db.pool.query(sql, args)).rows[0] as T;
  const modeOf = async (email: string) => (await one<{ sign_in_mode: string }>('SELECT sign_in_mode FROM users WHERE email = $1', [email])).sign_in_mode;
  const hasPassword = async (email: string) => !!(await one('SELECT 1 FROM password_credentials p JOIN users u ON u.id = p.user_id WHERE u.email = $1', [email]));
  const liveSessions = async (email: string) => (await one<{ n: number }>('SELECT count(*)::int AS n FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = $1 AND s.revoked_at IS NULL', [email])).n;

  /** A signed-out browser of one shape, with its own virtual authenticator. */
  async function open(v: (typeof VIEWPORTS)[number]) {
    const ctx = await browser.newContext(v.options);
    const p = await ctx.newPage();
    p.setDefaultTimeout(8000);
    p.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
    // Refusals are part of these journeys (401, 403, 409); anything else in the console is a fault.
    p.on('console', (m) => { if (m.type() === 'error' && !/status of (401|403|409)/.test(m.text())) problems.push(`console (${v.name}): ${m.text()}`); });
    const cdp = await ctx.newCDPSession(p);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
    return { ctx, p };
  }
  const axe = async (p: Page, label: string) => {
    const found: string[] = [];
    for (const colorScheme of ['light', 'dark'] as const) {
      await p.emulateMedia({ colorScheme });
      await p.waitForTimeout(400); // colour transitions and the dialog's entrance
      const r = await new AxeBuilder({ page: p }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
      found.push(...r.violations.map((x) => `${label} ${colorScheme}: ${x.id} ${x.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`));
    }
    await p.emulateMedia({ colorScheme: 'light' });
    return found;
  };
  const overflows = (p: Page) => p.evaluate('document.documentElement.scrollWidth > window.innerWidth') as Promise<boolean>;
  const toast = (p: Page, text: string | RegExp) => p.locator('#toast').filter({ hasText: text }).waitFor();

  async function register(p: Page, email: string) {
    await p.goto(`${base}/#/register`);
    await p.getByLabel('Email').fill(email);
    await p.getByLabel('Password').first().fill(PW);
    await p.getByRole('button', { name: /^Create/ }).click();
    await p.waitForURL((u) => !u.hash.startsWith('#/register'));
  }
  async function signIn(p: Page, email: string) {
    await p.goto(`${base}/#/signin`);
    await p.getByLabel('Email').fill(email);
    await p.getByLabel('Password').fill(PW);
    await p.getByRole('button', { name: 'Sign in', exact: true }).click();
    await p.waitForURL((u) => u.hash !== '#/signin');
  }
  const security = async (p: Page) => {
    await p.goto(`${base}/#/settings/security`);
    // Already there, goto() changes nothing, and a redraw still under way would close a sheet opened now.
    await p.reload();
    await p.getByRole('heading', { name: 'How you sign in' }).waitFor();
    await p.getByRole('heading', { name: 'Signed-in devices' }).waitFor();
  };
  /** The mode picker: in the page on a desktop, in a sheet on a phone. */
  async function picker(p: Page, phone: boolean) {
    if (!phone) return p.locator('form.si-picker');
    const sheet = p.getByRole('dialog', { name: 'Sign-in method' });
    if (!(await sheet.count())) await p.getByRole('button', { name: /^Sign-in method/ }).click();
    return sheet.locator('form.si-picker');
  }
  const radio = (form: ReturnType<Page['locator']>, label: string) => form.getByRole('radio', { name: new RegExp(`^${label}( \\(current\\))?$`) });
  /** Choose a passwordless mode, read the warning and stop at the confirmation prompt. */
  async function startSwitch(p: Page, phone: boolean, label: string) {
    const form = await picker(p, phone);
    await form.locator('label', { has: p.locator('strong', { hasText: new RegExp(`^${label}( \\(current\\))?$`) }) }).click();
    await form.getByRole('button', { name: 'Change sign-in method' }).click();
    const warning = p.getByRole('dialog', { name: 'Switch to passwordless?' });
    await warning.waitFor();
    await warning.getByRole('button', { name: 'Continue' }).click();
  }
  const prompt = (p: Page) => p.getByRole('dialog', { name: /Confirm it( is|’s) you/ });

  try {
    // The administrator sets up the instance and the provider, including the button label.
    await t.test('the administrator saves the sign-in button label, and it is read-only when the environment sets it', async () => {
      const { ctx, p } = await open(VIEWPORTS[0]);
      try {
        await register(p, ADMIN);
        await p.goto(`${base}/#/admin/signin`);
        await p.getByLabel('Turn on single sign-on').check();
        await p.getByLabel('Issuer URL').fill(ISSUER);
        await p.getByLabel('Client ID').fill('driveloom');
        await p.getByLabel('Client secret').fill('provider-secret');
        await p.getByLabel('Sign-in button label').fill(LABEL);
        await p.getByRole('button', { name: 'Save sign-on settings' }).click();
        await toast(p, 'Sign-on settings saved.');
        assert.equal(await p.getByLabel('Sign-in button label').inputValue(), LABEL);
        env.oidcButtonText = 'Sign in with the house account';
        await p.reload();
        const field = p.getByLabel('Sign-in button label');
        await field.waitFor();
        assert.equal(await field.isDisabled(), true);
        assert.equal(await field.inputValue(), 'Sign in with the house account');
        await p.getByText('Set on the server by DRIVELOOM_OIDC_BUTTON_TEXT.').waitFor();
        delete env.oidcButtonText;
        await p.reload();
        assert.equal(await p.getByLabel('Sign-in button label').inputValue(), LABEL, 'the saved label is kept');
      } finally { await ctx.close(); }
    });

    for (const v of VIEWPORTS) {
      const email = `modes-${v.name}@example.test`;
      const subject = `sub-${v.name}`;

      await t.test(`${v.name}: link the provider, add a passkey, go passwordless in every way and come back`, async () => {
        skewMs = 0;
        await db.pool.query('DELETE FROM rate_limits');
        claims = { subject, email: `${subject}@idp.test` };
        const { ctx, p } = await open(v);
        const other = await open(v);
        const puts: string[] = [];
        p.on('request', (r) => { if (r.method() === 'PUT' && r.url().endsWith('/v1/auth/sign-in-mode')) puts.push(r.postData() ?? ''); });
        try {
          await register(p, email);
          await signIn(other.p, email);
          await security(p);

          // Nothing passwordless is possible yet, and each choice says why.
          let form = await picker(p, v.phone);
          for (const label of ['Passkey only', 'Pocket ID only', 'Passkey or Pocket ID']) assert.equal(await radio(form, label).isDisabled(), true, `${label} is blocked`);
          await form.getByText('Add a passkey first.', { exact: true }).waitFor();
          await form.getByText('Link Pocket ID first.', { exact: true }).waitFor();
          assert.equal(await form.getByRole('button', { name: 'Change sign-in method' }).isDisabled(), true);
          if (v.phone) await p.keyboard.press('Escape');

          // Link, using the configured provider name.
          await p.getByRole('button', { name: 'Link Pocket ID' }).click();
          await p.getByText('Your identity provider is linked.').waitFor();
          assert.equal(new URL(p.url()).hash, '#/settings/security', 'the return query is dropped');
          await p.getByText(`${subject}@idp.test`).waitFor();

          // Add a passkey.
          if (v.phone) {
            await p.getByRole('button', { name: 'Add a passkey' }).click();
            await p.getByRole('dialog', { name: 'Add a passkey' }).getByRole('button', { name: 'Add a passkey' }).click();
          } else await p.getByRole('button', { name: 'Add a passkey' }).click();
          await toast(p, 'Passkey added.');
          assert.deepEqual(await axe(p, `${v.name} account`), []);
          assert.equal(await overflows(p), false, 'the account screen overflows');

          // Cancelling the warning, then the confirmation, changes nothing.
          form = await picker(p, v.phone);
          await form.locator('label', { hasText: 'Only a passkey signs you in.' }).click();
          await form.getByRole('button', { name: 'Change sign-in method' }).click();
          const warning = p.getByRole('dialog', { name: 'Switch to passwordless?' });
          await warning.getByText(/Your password is deleted and your other devices are signed out\./).waitFor();
          assert.deepEqual(await axe(p, `${v.name} switch warning`), []);
          await warning.getByRole('button', { name: 'Cancel' }).click();
          await warning.waitFor({ state: 'detached' });
          if (v.phone) await p.keyboard.press('Escape');
          assert.equal(await modeOf(email), 'any');
          assert.equal(puts.length, 0);

          // Passkey only: confirmed with the passkey even though the session is fresh, and nothing else is offered.
          await startSwitch(p, v.phone, 'Passkey only');
          let ask = prompt(p);
          await ask.getByRole('button', { name: 'Confirm with passkey' }).waitFor();
          assert.equal(await ask.getByLabel('Password').count(), 0);
          assert.equal(await ask.getByRole('button', { name: 'Confirm with Pocket ID' }).count(), 0);
          assert.deepEqual(await axe(p, `${v.name} confirmation`), []);
          assert.equal(await liveSessions(email), 2);
          await ask.getByRole('button', { name: 'Confirm with passkey' }).click();
          await toast(p, 'Sign-in method changed to “Passkey only”.');
          assert.equal(await modeOf(email), 'passkey');
          assert.equal(await hasPassword(email), false);
          assert.equal(await liveSessions(email), 1, 'the other device is signed out');
          await p.getByText('Not used while you sign in without a password.').first().waitFor();
          assert.equal(await p.getByLabel('New password').count(), 0);
          assert.equal(await p.getByRole('button', { name: 'Set up' }).count(), 0, 'no authenticator setup');
          // Provider only needs a confirmation this mode does not accept, so it says how to get there.
          form = await picker(p, v.phone);
          assert.equal(await radio(form, 'Pocket ID only').isDisabled(), true);
          await form.getByText(/Switch to “Passkey or Pocket ID” first/).waitFor();
          if (v.phone) await p.keyboard.press('Escape');

          // A passwordless account can do what needs a recent sign-in: here, create an API key.
          skewMs = 3_600_000;
          await p.getByRole('button', { name: 'Create API key' }).click();
          const keyForm = p.getByRole('dialog', { name: 'Create an API key' });
          await keyForm.getByLabel('Name').fill('Script');
          await keyForm.getByRole('checkbox', { name: 'Allow creating vehicles' }).check();
          await keyForm.getByRole('button', { name: 'Create key' }).click();
          ask = prompt(p);
          assert.equal(await ask.getByLabel('Password').count(), 0);
          await ask.getByRole('button', { name: 'Confirm with passkey' }).click();
          const shown = p.getByRole('dialog', { name: 'API key created' });
          await shown.waitFor();
          await shown.getByRole('button', { name: 'I have stored it' }).click();
          skewMs = 0;

          // Passkey or Pocket ID, then provider only: that one leaves the page and waits for a click.
          await security(p);
          await startSwitch(p, v.phone, 'Passkey or Pocket ID');
          await prompt(p).getByRole('button', { name: 'Confirm with passkey' }).click();
          await toast(p, 'Sign-in method changed to “Passkey or Pocket ID”.');
          await security(p);
          await startSwitch(p, v.phone, 'Pocket ID only');
          ask = prompt(p);
          assert.equal(await ask.getByRole('button', { name: 'Confirm with passkey' }).count(), 0);
          const before = puts.length;
          await ask.getByRole('button', { name: 'Confirm with Pocket ID' }).click();
          await p.getByText('Confirmed. Press “Finish switching” to change to “Pocket ID only”.').waitFor();
          form = await picker(p, v.phone);
          assert.equal(await radio(form, 'Pocket ID only').isChecked(), true, 'the waiting choice is preselected');
          const finish = form.getByRole('button', { name: 'Finish switching' });
          await finish.waitFor();
          await p.waitForLoadState('networkidle');
          assert.equal(puts.length, before, 'nothing is changed on page load');
          assert.equal(await modeOf(email), 'passkey_or_oidc');
          assert.equal(await p.evaluate('sessionStorage.getItem("driveloom.sign-in-pending")'), null);
          await finish.click();
          await toast(p, 'Sign-in method changed to “Pocket ID only”.');
          assert.equal(await modeOf(email), 'oidc');

          // With the provider only, a recent sign-in comes from the provider, and the action is not replayed.
          skewMs = 3_600_000;
          await security(p);
          await p.getByRole('button', { name: 'Add a passkey' }).click();
          if (v.phone) await p.getByRole('dialog', { name: 'Add a passkey' }).getByRole('button', { name: 'Add a passkey' }).click();
          ask = prompt(p);
          await ask.getByRole('button', { name: 'Confirm with Pocket ID' }).waitFor();
          assert.equal(await ask.getByRole('button', { name: 'Confirm with passkey' }).count(), 0);
          assert.equal(await ask.getByLabel('Password').count(), 0);
          await ask.getByRole('button', { name: 'Confirm with Pocket ID' }).click();
          await p.getByText('Confirmed. Make your change again.').waitFor();

          // A provider that does not ask again confirms nothing.
          staleAuthTime = true;
          await security(p);
          skewMs = 7_200_000;
          await p.getByRole('button', { name: 'Add a passkey' }).click();
          if (v.phone) await p.getByRole('dialog', { name: 'Add a passkey' }).getByRole('button', { name: 'Add a passkey' }).click();
          await prompt(p).getByRole('button', { name: 'Confirm with Pocket ID' }).click();
          await p.getByRole('alert').filter({ hasText: 'did not confirm it is you' }).waitFor();
          staleAuthTime = false;
          skewMs = 0;

          // Back to passwords, then add one.
          await db.pool.query('DELETE FROM rate_limits');
          await security(p);
          form = await picker(p, v.phone);
          await form.locator('label', { has: p.locator('strong', { hasText: 'Password, passkey or Pocket ID' }) }).click();
          await form.getByRole('button', { name: 'Change sign-in method' }).click();
          // The session may need confirming first; only the provider is offered.
          const needs = prompt(p);
          await Promise.race([needs.waitFor(), toast(p, 'You can now add a password.')]);
          if (await needs.count()) {
            await needs.getByRole('button', { name: 'Confirm with Pocket ID' }).click();
            await p.getByText('Confirmed. Make your change again.').waitFor();
            form = await picker(p, v.phone);
            await form.locator('label', { has: p.locator('strong', { hasText: 'Password, passkey or Pocket ID' }) }).click();
            await form.getByRole('button', { name: 'Change sign-in method' }).click();
          }
          await toast(p, 'You can now add a password.');
          assert.equal(await modeOf(email), 'any');
          await p.getByText('You have no password. You can add one below.').waitFor();
          if (v.phone) {
            await p.getByRole('button', { name: /^Password/ }).click();
            const sheet = p.getByRole('dialog', { name: 'Add a password' });
            await sheet.getByLabel('New password').fill(PW);
            await sheet.getByRole('button', { name: 'Add password' }).click();
          } else {
            await p.getByLabel('New password').fill(PW);
            await p.getByRole('button', { name: 'Add password' }).click();
          }
          await toast(p, 'Password saved.');
          assert.equal(await hasPassword(email), true);
        } finally { staleAuthTime = false; skewMs = 0; await ctx.close(); await other.ctx.close(); }
      });

      await t.test(`${v.name}: the sign-in screen, a refused method and the administrator's reset`, async () => {
        await db.pool.query('DELETE FROM rate_limits');
        await db.pool.query("UPDATE users SET sign_in_mode = 'passkey' WHERE email = $1", [email]);
        claims = { subject, email: `${subject}@idp.test` };
        const user = await open(v);
        const admin = await open(v);
        try {
          await user.p.goto(`${base}/#/signin`);
          await user.p.getByRole('button', { name: LABEL }).waitFor();
          // Nothing depends on what is typed.
          await user.p.getByLabel('Email').fill(email);
          assert.equal(await user.p.getByLabel('Password').isVisible(), true);
          assert.deepEqual(await axe(user.p, `${v.name} sign-in`), []);
          await user.p.getByRole('button', { name: LABEL }).click();
          await user.p.getByRole('alert').filter({ hasText: 'This account does not allow that sign-in method. Use your passkey.' }).waitFor();

          const a = admin.p;
          await signIn(a, ADMIN);
          await a.goto(`${base}/#/admin/users`);
          if (v.phone) {
            await a.getByRole('button', { name: new RegExp(email.replace(/\./g, '\\.')) }).click();
            const sheet = a.getByRole('dialog', { name: email });
            await sheet.getByText('Passkey only').waitFor();
            await sheet.getByRole('button', { name: 'Reset sign-in method' }).click();
          } else {
            const line = a.getByRole('row', { name: new RegExp(email.replace(/\./g, '\\.')) });
            await line.getByText('Passkey only').waitFor();
            assert.deepEqual(await axe(a, `${v.name} admin accounts`), []);
            await line.getByRole('button', { name: 'Reset sign-in method' }).click();
          }
          const sure = a.getByRole('dialog').filter({ hasText: 'No password is set for them.' });
          await sure.getByRole('button', { name: 'Reset', exact: true }).click();
          await toast(a, 'Sign-in method reset.');
          assert.equal(await modeOf(email), 'any');
        } finally { await user.ctx.close(); await admin.ctx.close(); }
      });

      await t.test(`${v.name}: provider-only registration`, async () => {
        await db.pool.query('DELETE FROM rate_limits');
        const joiner = `joiner-${v.name}@idp.test`;
        claims = { subject: `join-${v.name}`, email: joiner };
        config.registration = 'oidc';
        const { ctx, p } = await open(v);
        try {
          await p.goto(`${base}/#/signin`);
          await p.getByRole('link', { name: 'Create an account' }).click();
          await p.getByText('New accounts are created through your identity provider.').waitFor();
          await p.getByRole('heading', { name: 'Have an invitation?' }).waitFor();
          assert.equal(await p.getByLabel('Invitation code').getAttribute('required'), '', 'a password account needs an invitation');
          const units = p.getByRole('group', { name: 'Your units' });
          assert.equal(await units.count(), 1, 'one set of units serves both ways in');
          const unitsBox = (await units.boundingBox())!, button = (await p.getByRole('button', { name: 'Sign up with your identity provider' }).boundingBox())!;
          assert.ok(unitsBox.y + unitsBox.height <= button.y, 'units are chosen above the provider button');
          assert.deepEqual(await axe(p, `${v.name} registration`), []);
          await p.getByRole('button', { name: 'Sign up with your identity provider' }).click();
          await p.waitForURL((u) => !u.hash.startsWith('#/register'));
          for (let i = 0; i < 50 && !(await one('SELECT 1 FROM users WHERE email = $1', [joiner])); i++) await p.waitForTimeout(100);
          assert.ok(await one('SELECT 1 FROM users WHERE email = $1', [joiner]), 'the account was created');
        } finally { config.registration = 'open'; await ctx.close(); }
      });
    }

    await t.test('the invitation screen words provider-only registration', async () => {
      await db.pool.query('DELETE FROM rate_limits');
      config.registration = 'oidc';
      const { ctx, p } = await open(VIEWPORTS[0]);
      try {
        await signIn(p, ADMIN);
        await p.goto(`${base}/#/admin/invites`);
        await p.getByText('New accounts are created through your identity provider or an invitation.').waitFor();
      } finally { config.registration = 'open'; await ctx.close(); }
    });

    assert.deepEqual(problems, []);
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await db.drop();
  }
});
