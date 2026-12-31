// About DriveLoom in the real application: both shells, signed out and signed
// in, its links and build text, and axe in both themes. Set ABOUT_SHOTS to a
// directory to also save screenshots.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { chromium, type Page, type Locator } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { createApplication } from '../../src/application.ts';
import { defaultConfig } from '../../src/auth/config.ts';
import { trustFromList } from '../../src/http/ip.ts';
import { Integrations } from '../../src/admin/integrations.ts';
import { createTestDb } from '../helpers/index.ts';
import { API_VERSION } from '../../src/version.ts';

const skip = process.env['DATABASE_URL'] ? false : 'DATABASE_URL not set';
const WEB = fileURLToPath(new URL('../../../web/', import.meta.url));
const SHOTS = process.env['ABOUT_SHOTS'];
const REPO = 'https://github.com/Aulteran/DriveLoom';
const SHA = '0123456789abcdef0123456789abcdef01234567';
const ADMIN = { email: 'admin@example.test', password: 'correct horse battery' };

test('About DriveLoom', { skip, timeout: 240_000 }, async (t: TestContext) => {
  const db = (await createTestDb())!;
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const config = defaultConfig({ publicOrigin: base, secretKey: Buffer.alloc(32, 9), registration: 'closed', secureCookies: false, ipTrust: trustFromList([]) });
  const integrations = new Integrations(db.pool, config.secretKey, base, { smtp: null, oidc: null });
  await integrations.load();
  const deps = { db: db.pool, config, integrations, get mailer() { return integrations.mailer; }, get oidc() { return integrations.oidc; }, now: () => new Date() };
  const handler = createApplication(deps, { webDir: WEB });
  server.on('request', (q, s) => void handler(q, s));
  const browser = await chromium.launch();
  const problems: string[] = [];
  const saved = { commit: process.env['DRIVELOOM_BUILD_COMMIT'], date: process.env['DRIVELOOM_BUILD_DATE'] };
  const build = (commit: string, date: string) => { process.env['DRIVELOOM_BUILD_COMMIT'] = commit; process.env['DRIVELOOM_BUILD_DATE'] = date; };

  const watch = (p: Page) => {
    // The signed-out session probe is an expected 401.
    p.on('console', (m) => { if (m.type() === 'error' && !/status of 401/.test(m.text())) problems.push(`console: ${m.text()}`); });
    p.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
    p.setDefaultTimeout(8000);
    return p;
  };
  const axe = async (p: Page, label: string) => (await new AxeBuilder({ page: p }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze())
    .violations.map((v) => `${label}: ${v.id} (${v.impact}) ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`);
  /** axe (and a screenshot) in both themes, once entrance animations are over. */
  const bothThemes = async (p: Page, label: string) => {
    const out: string[] = [];
    for (const colorScheme of ['dark', 'light'] as const) {
      await p.emulateMedia({ colorScheme });
      await p.waitForTimeout(700);
      out.push(...await axe(p, `${label} ${colorScheme}`));
      if (SHOTS) await p.screenshot({ path: path.join(SHOTS, `${label}-${colorScheme}.png`) });
    }
    return out;
  };
  const link = async (dialog: Locator, name: string, href: string) => {
    const a = dialog.getByRole('link', { name: `${name} (opens in a new tab)`, exact: true });
    await a.waitFor();
    assert.equal(await a.getAttribute('href'), href);
    assert.equal(await a.getAttribute('target'), '_blank');
    assert.equal(await a.getAttribute('rel'), 'noopener noreferrer');
  };
  /** The dialog is open: check what it says for the build now configured. */
  const contents = async (p: Page, commit: boolean) => {
    const d = p.getByRole('dialog', { name: 'About DriveLoom' });
    await d.getByText('DriveLoom is free and open-source software, made by Aadil Hussain.').waitFor();
    await link(d, 'github.com/Aulteran/DriveLoom', REPO);
    await link(d, 'AGPL-3.0', `${REPO}/blob/HEAD/LICENSE`);
    await d.getByText(API_VERSION, { exact: true }).waitFor();
    await d.getByText('API version', { exact: true }).waitFor();
    if (commit) {
      await link(d, '0123456', `${REPO}/commit/${SHA}`);
      await d.getByText('built 2026-12-31').waitFor();
      assert.equal(await d.getByText('Development build').count(), 0);
    } else {
      await d.getByText('Development build', { exact: true }).waitFor();
      assert.equal(await d.getByRole('link').count(), 2, 'no commit link');
    }
    assert.equal(await p.evaluate('document.documentElement.scrollWidth > document.documentElement.clientWidth'), false, 'no sideways scroll');
    return d;
  };

  const desktop = { width: 1280, height: 800 };
  const phone = { width: 390, height: 844 };
  let state: Awaited<ReturnType<Awaited<ReturnType<typeof browser.newContext>>['storageState']>>;
  try {
    // The first account first, so that signed out means the sign-in screen rather than first-run setup.
    {
      const ctx = await browser.newContext({ viewport: desktop });
      const p = watch(await ctx.newPage());
      try {
        await p.goto(`${base}/`);
        await p.getByRole('button', { name: 'About DriveLoom' }).waitFor(); // the first-run setup screen has it too
        await p.getByLabel('Email').fill(ADMIN.email);
        await p.getByLabel('Password').first().fill(ADMIN.password);
        await p.getByRole('button', { name: 'Create administrator account' }).click();
        await p.getByRole('heading', { name: 'Welcome to DriveLoom' }).waitFor();
        state = await ctx.storageState();
      } finally { await ctx.close(); }
    }
    for (const [shell, viewport] of [['desktop', desktop], ['phone', phone]] as const) {
      await t.test(`signed out on ${shell}: the sign-in screen links to it`, async () => {
        const ctx = await browser.newContext({ viewport });
        const p = watch(await ctx.newPage());
        try {
          build(SHA, '2026-12-31T08:30:00Z');
          await p.goto(`${base}/`);
          await p.getByRole('heading', { name: 'Sign in' }).waitFor();
          const open = p.getByRole('button', { name: 'About DriveLoom' });
          await open.waitFor();
          assert.deepEqual(await bothThemes(p, `${shell}-signin`), []);
          await open.click();
          let d = await contents(p, true);
          assert.deepEqual(await bothThemes(p, `${shell}-signedout-about`), []);
          await p.keyboard.press('Escape');
          await d.waitFor({ state: 'detached' });
          build('nonsense', '');
          await open.click();
          d = await contents(p, false);
          assert.deepEqual(await bothThemes(p, `${shell}-signedout-devbuild`), []);
          await d.getByRole('button', { name: 'Close' }).click();
          await d.waitFor({ state: 'detached' });
        } finally { await ctx.close(); }
      });
    }

    await t.test('signed in on desktop: the sidebar footer links to it', async () => {
      const ctx = await browser.newContext({ viewport: desktop, storageState: state });
      const p = watch(await ctx.newPage());
      try {
        build(SHA, '2026-12-31');
        await p.goto(`${base}/`);
        await p.getByRole('heading', { name: 'Welcome to DriveLoom' }).waitFor();
        await p.locator('#sidebar').getByRole('button', { name: 'About DriveLoom' }).click();
        const d = await contents(p, true);
        assert.deepEqual(await bothThemes(p, 'desktop-signedin-about'), []);
        await d.getByRole('button', { name: 'Close' }).click();
        await d.waitFor({ state: 'detached' });
        assert.deepEqual(await bothThemes(p, 'desktop-signedin-footer'), []);
      } finally { await ctx.close(); }
    });

    await t.test('signed in on a phone: More opens it in a sheet', async () => {
      const ctx = await browser.newContext({ viewport: phone, storageState: state });
      const p = watch(await ctx.newPage());
      try {
        build(SHA, '2026-12-31');
        await p.goto(`${base}/#/more`);
        const open = p.getByRole('navigation', { name: 'About' }).getByRole('button', { name: 'About DriveLoom' });
        await open.waitFor();
        assert.deepEqual(await bothThemes(p, 'phone-more'), []);
        await open.click();
        const d = await contents(p, true);
        assert.match(await d.getAttribute('class') ?? '', /m-sheet/);
        assert.deepEqual(await bothThemes(p, 'phone-signedin-about'), []);
        await d.getByRole('button', { name: 'Close' }).click();
        await d.waitFor({ state: 'detached' });
      } finally { await ctx.close(); }
    });

    assert.deepEqual(problems, [], 'no console errors, page errors or CSP violations');
  } finally {
    if (saved.commit === undefined) delete process.env['DRIVELOOM_BUILD_COMMIT']; else process.env['DRIVELOOM_BUILD_COMMIT'] = saved.commit;
    if (saved.date === undefined) delete process.env['DRIVELOOM_BUILD_DATE']; else process.env['DRIVELOOM_BUILD_DATE'] = saved.date;
    await browser.close();
    server.close(); server.closeAllConnections();
    await db.drop();
  }
});
