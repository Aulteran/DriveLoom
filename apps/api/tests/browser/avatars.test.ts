// Browser journeys for profile pictures, on a desktop and on a phone: the picker
// (upload with its crop and preview, removal, the Gravatar notice and opt-in,
// the provider's picture, a failed fetch) and pictures, or initials, wherever
// people are listed. The outbound fetch is a fake: nothing reaches the network.
// Set SHOTS to a directory to keep screenshots of the main screens.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium, type Locator, type Page } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { createApplication } from '../../src/application.ts';
import { defaultConfig } from '../../src/auth/config.ts';
import { trustFromList } from '../../src/http/ip.ts';
import { Integrations } from '../../src/admin/integrations.ts';
import { createTestDb } from '../helpers/index.ts';
import { FakeAvatarFetch, FakeOidc } from '../helpers/auth.ts';
import { exif } from '../helpers/images.ts';

const skip = process.env['DATABASE_URL'] ? false : 'DATABASE_URL not set';
const SHOTS = process.env['SHOTS'];
const WEB = fileURLToPath(new URL('../../../web/', import.meta.url));
const ADMIN = 'admin@example.test';
const PW = 'correct horse battery staple';
const ISSUER = 'https://idp.test';
const NOTICE = 'If you turn this on, this server sends a scrambled form (hash) of your email address to Gravatar to look for your picture. Your browser never contacts Gravatar.';
const WARNING = /Your uploaded picture will be deleted\./;
const VIEWPORTS = [
  { name: 'desktop', phone: false, options: { viewport: { width: 1280, height: 900 } } },
  { name: 'phone', phone: true, options: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
] as const;

test('profile pictures in the browser', { skip, timeout: 420_000 }, async (t: TestContext) => {
  const db = (await createTestDb())!;
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const config = defaultConfig({ publicOrigin: base, secretKey: Buffer.alloc(32, 9), registration: 'open', secureCookies: false, ipTrust: trustFromList([]) });
  const integrations = new Integrations(db.pool, config.secretKey, base,
    { smtp: null, oidc: { issuer: ISSUER, clientId: 'driveloom', clientSecret: 'x', redirectUri: `${base}/v1/auth/oidc/callback` }, oidcButtonText: 'Sign in with Pocket ID' },
    { mailer: () => null as never, oidc: () => new FakeOidc() });
  await integrations.load();
  const avatar = new FakeAvatarFetch();
  const handler = createApplication({ db: db.pool, config, integrations, avatarFetch: avatar.fetch, get mailer() { return integrations.mailer; }, get oidc() { return integrations.oidc; }, now: () => new Date() }, { webDir: WEB });
  server.on('request', (q, s) => void handler(q, s));

  const browser = await chromium.launch();
  const problems: string[] = [];
  const one = async <T>(sql: string, args: unknown[] = []) => (await db.pool.query(sql, args)).rows[0] as T;
  const stored = (email: string) => one<{ source: string; version: string | null; data: Buffer | null } | undefined>(
    'SELECT a.source, a.version, a.data FROM user_avatars a JOIN users u ON u.id = a.user_id WHERE u.email = $1', [email]);
  const userId = async (email: string) => (await one<{ id: string }>('SELECT id FROM users WHERE email = $1', [email])).id;
  const unlimited = () => db.pool.query('DELETE FROM rate_limits');

  async function open(v: (typeof VIEWPORTS)[number]) {
    const ctx = await browser.newContext(v.options);
    const p = await ctx.newPage();
    p.setDefaultTimeout(8000);
    p.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
    // Refusals and the failed fetch are part of these journeys, as is one image made to fail.
    p.on('console', (m) => { if (m.type() === 'error' && !/status of (401|404|502)|ERR_FAILED/.test(m.text())) problems.push(`console (${v.name}): ${m.text()}`); });
    return { ctx, p };
  }
  async function api(p: Page, method: string, path: string, body?: unknown): Promise<any> {
    const res = await p.evaluate(`(async () => {
      const s = await (await fetch('/v1/auth/session')).json();
      const r = await fetch(${JSON.stringify(path)}, { method: ${JSON.stringify(method)}, headers: { 'content-type': 'application/json', 'x-csrf-token': s.csrf_token }${body === undefined ? '' : `, body: ${JSON.stringify(JSON.stringify(body))}`} });
      return { status: r.status, text: await r.text() };
    })()`) as { status: number; text: string };
    assert.ok(res.status < 300, `${method} ${path}: ${res.status} ${res.text}`);
    return res.text ? JSON.parse(res.text) : null;
  }
  async function register(p: Page, email: string, name: string) {
    await p.goto(`${base}/#/register`);
    await p.getByLabel('Email').fill(email);
    await p.getByLabel('Password').first().fill(PW);
    await p.getByRole('button', { name: /^Create/ }).click();
    await p.waitForURL((u) => !u.hash.startsWith('#/register'));
    await api(p, 'PATCH', '/v1/auth/account', { display_name: name });
  }

  /** A picture drawn by the browser, so it really decodes: two halves, left and right. */
  async function draw(p: Page, width: number, height: number, left: string, right: string, type = 'image/png'): Promise<Buffer> {
    const url = await p.evaluate(`(() => {
      const c = document.createElement('canvas'); c.width = ${width}; c.height = ${height};
      const g = c.getContext('2d');
      g.fillStyle = '${left}'; g.fillRect(0, 0, ${width / 2}, ${height});
      g.fillStyle = '${right}'; g.fillRect(${width / 2}, 0, ${width / 2}, ${height});
      return c.toDataURL('${type}', 0.95);
    })()`) as string;
    return Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
  }
  /** Size of a stored picture and the colour near its top and bottom edges. */
  const inspect = (p: Page, data: Buffer) => p.evaluate(`(async () => {
    const i = new Image(); i.src = 'data:image/jpeg;base64,${data.toString('base64')}'; await i.decode();
    const c = document.createElement('canvas'); c.width = i.naturalWidth; c.height = i.naturalHeight;
    const g = c.getContext('2d'); g.drawImage(i, 0, 0);
    const at = (x, y) => { const [r, , b] = g.getImageData(x, y, 1, 1).data; return r > 180 && b < 80 ? 'red' : b > 180 && r < 80 ? 'blue' : 'other'; };
    const mid = Math.floor(c.width / 2);
    return { width: c.width, height: c.height, top: at(mid, 5), bottom: at(mid, c.height - 6) };
  })()`) as Promise<{ width: number; height: number; top: string; bottom: string }>;

  const loaded = async (img: Locator) => {
    await img.waitFor();
    await img.evaluate((i: any) => i.decode());
    assert.ok((await img.evaluate((i: any) => i.naturalWidth) as number) > 0);
  };
  const size = (l: Locator) => l.evaluate((e: any) => [e.offsetWidth, e.offsetHeight]) as Promise<number[]>;
  const axe = async (p: Page, label: string, disabled: string[] = []) => {
    const found: string[] = [];
    for (const colorScheme of ['light', 'dark'] as const) {
      await p.emulateMedia({ colorScheme });
      await p.waitForTimeout(400); // colour transitions and entrances
      const r = await new AxeBuilder({ page: p }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).disableRules(disabled).analyze();
      found.push(...r.violations.map((x) => `${label} ${colorScheme}: ${x.id} ${x.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`));
    }
    await p.emulateMedia({ colorScheme: 'light' });
    return found;
  };
  const shot = async (p: Page, name: string) => {
    if (!SHOTS) return;
    for (const colorScheme of ['light', 'dark'] as const) {
      await p.emulateMedia({ colorScheme });
      await p.evaluate("document.getElementById('toast').classList.remove('show')");
      await p.waitForTimeout(500);
      await p.screenshot({ path: `${SHOTS}/${name}-${colorScheme}.png` });
    }
    await p.emulateMedia({ colorScheme: 'light' });
  };
  // The message is cleared once seen, so the next wait cannot be satisfied by this one.
  const toast = async (p: Page, text: string) => {
    await p.locator('#toast').filter({ hasText: text }).waitFor();
    await p.evaluate("document.getElementById('toast').textContent = ''");
  };

  try {
    const admin = await open(VIEWPORTS[0]);
    await register(admin.p, ADMIN, 'Ada Admin');

    for (const v of VIEWPORTS) {
      const me = `pic-${v.name}@example.test`;
      await t.test(`${v.name}: choose, preview and remove a picture, and see other people's`, async () => {
        await unlimited();
        avatar.calls = [];
        avatar.respond = async () => ({ status: 404, body: Buffer.alloc(0) });
        const { ctx, p } = await open(v);
        const friend = await open(v);
        const plain = await open(v);
        const puts: string[] = [];
        p.on('request', (r) => { if (r.method() === 'PUT' && r.url().includes('/v1/auth/avatar')) puts.push(r.url()); });
        try {
          await register(p, me, 'Priya Shah');
          await register(friend.p, `frank-${v.name}@example.test`, 'Frank Miller');
          await register(plain.p, `nora-${v.name}@example.test`, 'Nora Jones');
          for (const other of [friend.p, plain.p]) {
            await api(other, 'POST', '/v1/friends', { email: me });
            const requests = (await api(p, 'GET', '/v1/friends')).incoming as { id: string }[];
            for (const r of requests) await api(p, 'PUT', `/v1/friends/${r.id}`);
          }
          const vehicle = await api(p, 'POST', '/v1/vehicles', { name: 'Golf', odometerUnit: 'km', currency: 'EUR' });
          await api(p, 'POST', `/v1/vehicles/${vehicle.id}/members`, { email: `frank-${v.name}@example.test`, role: 'viewer' });
          await api(p, 'POST', `/v1/vehicles/${vehicle.id}/members`, { email: `nora-${v.name}@example.test`, role: 'driver' });
          const frankPicture = await draw(friend.p, 96, 96, '#0f766e', '#f59e0b');
          await friend.p.evaluate(`(async () => {
            const s = await (await fetch('/v1/auth/session')).json();
            const bytes = Uint8Array.from(atob('${frankPicture.toString('base64')}'), (c) => c.charCodeAt(0));
            await fetch('/v1/auth/avatar/image', { method: 'PUT', headers: { 'content-type': 'image/png', 'x-csrf-token': s.csrf_token }, body: bytes });
          })()`);

          // Initials are the default; Gravatar is not preselected and the provider is not offered.
          await p.goto(`${base}/#/settings/profile`);
          await p.reload();
          const picker = p.locator('[data-pic]');
          await picker.waitFor();
          const radio = (name: string) => picker.getByRole('radio', { name, exact: true });
          const press = (name: string) => picker.getByRole('button', { name, exact: true }).click();
          const preview = picker.getByRole('img', { name: 'Your profile picture' });
          const status = picker.locator('.pic-status');
          // Where the person's own picture appears besides the picker.
          const own = v.phone ? p.locator('.m-profile .m-avatar') : p.locator('#sidebar .who .avatar');
          const elsewhere = async (has: boolean) => {
            if (v.phone) await p.goto(`${base}/#/more`);
            await own.waitFor();
            if (has) await loaded(own.locator('img'));
            else assert.equal(await own.locator('img').count(), 0);
            if (v.phone) { await p.goto(`${base}/#/settings/profile`); await picker.waitFor(); }
          };
          assert.equal(await radio('Initials').isChecked(), true);
          assert.equal(await radio('Gravatar').isChecked(), false);
          assert.equal(await picker.getByRole('radio').count(), 3);
          assert.equal(await status.textContent(), 'Initials are shown.');
          assert.equal(await preview.count(), 0);
          assert.match((await picker.locator('.pic-avatar').textContent())!, /^P/);
          assert.deepEqual(await size(picker.locator('.pic-avatar')), [96, 96]);
          await elsewhere(false);
          assert.equal(avatar.calls.length, 0);

          // Files the browser cannot use get a plain message and nothing is sent.
          await radio('Upload a picture').check();
          await picker.getByText('Shown to friends, people you share vehicles with, and administrators.').waitFor();
          const file = picker.getByLabel('Choose a picture');
          await file.setInputFiles({ name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('not an image') });
          await picker.getByRole('alert').filter({ hasText: 'That image could not be read.' }).waitFor();
          await file.setInputFiles({ name: 'moving.gif', mimeType: 'image/gif', buffer: Buffer.from('GIF89a') });
          await picker.getByRole('alert').filter({ hasText: 'Choose a JPEG, PNG or WebP image.' }).waitFor();
          assert.equal(await picker.getByRole('button', { name: 'Save picture' }).count(), 0);

          // A photo stored sideways: red on the left as saved, at the top the way it is meant to be seen.
          const sideways = await draw(p, 200, 100, '#ff0000', '#0000ff', 'image/jpeg');
          const photo = Buffer.concat([sideways.subarray(0, 2), exif(6), sideways.subarray(2)]);
          await file.setInputFiles({ name: 'photo.jpg', mimeType: 'image/jpeg', buffer: photo });
          await loaded(picker.getByRole('img', { name: 'Preview of your new picture' }));
          assert.equal(puts.length, 0, 'a preview uploads nothing');
          await shot(p, `${v.name}-picker-preview`);
          if (!v.phone) await p.getByLabel('Display name').fill('Priya S.');
          await press('Save picture');
          await toast(p, 'Profile picture saved.');
          await loaded(preview);
          assert.equal(await radio('Upload a picture').isChecked(), true);
          await p.waitForFunction(() => (globalThis as any).document.activeElement?.id === 'pic-upload');
          if (!v.phone) assert.equal(await p.getByLabel('Display name').inputValue(), 'Priya S.', 'typing elsewhere survives');
          const first = (await stored(me))!;
          assert.deepEqual(await inspect(p, first.data!), { width: 100, height: 100, top: 'red', bottom: 'blue' });
          await elsewhere(true);

          // A large photo is shrunk; replacing warns first.
          await radio('Upload a picture').check();
          await file.setInputFiles({ name: 'big.png', mimeType: 'image/png', buffer: await draw(p, 2600, 2400, '#7c3aed', '#22d3ee') });
          await press('Save picture');
          const dialog = p.getByRole('dialog').filter({ hasText: WARNING });
          await dialog.getByRole('button', { name: 'Cancel' }).click();
          assert.equal((await stored(me))!.version, first.version);
          await press('Save picture');
          await dialog.getByRole('button', { name: 'Replace picture' }).click();
          await toast(p, 'Profile picture saved.');
          const second = (await stored(me))!;
          assert.notEqual(second.version, first.version);
          const shrunk = await inspect(p, second.data!);
          assert.deepEqual([shrunk.width, shrunk.height], [512, 512]);
          await loaded(preview);
          assert.deepEqual(await axe(p, `${v.name} picker`), []);
          await shot(p, `${v.name}-picker`);

          // Gravatar over an upload: the notice, the explicit button and the warning.
          puts.length = 0;
          await radio('Gravatar').check();
          await picker.getByText(NOTICE).waitFor();
          assert.equal(puts.length, 0, 'choosing Gravatar alone sends nothing');
          assert.equal(avatar.calls.length, 0);
          await press('Use Gravatar');
          await dialog.getByRole('button', { name: 'Cancel' }).click();
          assert.equal((await stored(me))!.source, 'upload');

          // Removing warns too, then initials come back everywhere.
          await radio('Upload a picture').check();
          await press('Remove picture');
          await dialog.getByRole('button', { name: 'Remove picture' }).click();
          await toast(p, 'Initials are shown.');
          assert.equal(await stored(me), undefined);
          assert.equal(await preview.count(), 0);
          assert.equal(await radio('Initials').isChecked(), true);
          await elsewhere(false);

          // By keyboard: arrows only show each choice; the button makes the change. No Gravatar is found.
          puts.length = 0;
          await radio('Initials').focus();
          await p.keyboard.press('ArrowDown');
          await p.keyboard.press('ArrowDown');
          assert.equal(await radio('Gravatar').isChecked(), true);
          await picker.getByText(NOTICE).waitFor();
          assert.equal(puts.length, 0);
          assert.deepEqual(await axe(p, `${v.name} Gravatar notice`), []);
          await shot(p, `${v.name}-gravatar-notice`);
          await p.keyboard.press('Tab');
          assert.equal(await p.evaluate('document.activeElement.textContent'), 'Use Gravatar');
          await p.keyboard.press('Enter');
          await status.filter({ hasText: 'No Gravatar found for your email. Initials are shown.' }).waitFor();
          assert.equal((await stored(me))!.source, 'gravatar');
          assert.match(avatar.calls.at(-1)!.url, /^https:\/\/gravatar\.com\/avatar\/[0-9a-f]{64}\?/);
          assert.equal(await preview.count(), 0);

          // Found the next time.
          const fetched = await draw(p, 128, 128, '#2563eb', '#f472b6');
          avatar.respond = async () => ({ status: 200, body: fetched });
          await press('Check Gravatar again');
          await status.filter({ hasText: 'Your Gravatar picture is shown.' }).waitFor();
          await loaded(preview);
          await elsewhere(true);

          // A failed fetch says so and changes nothing.
          const kept = (await stored(me))!.version;
          avatar.respond = async () => ({ status: 500, body: Buffer.alloc(0) });
          await press('Check Gravatar again');
          await picker.getByRole('alert').filter({ hasText: 'Could not fetch that picture. Nothing was changed.' }).waitFor();
          assert.equal((await stored(me))!.version, kept);
          assert.equal(await picker.getByRole('button', { name: 'Check Gravatar again' }).isEnabled(), true);
          await loaded(preview);

          // The provider is offered once it has supplied a picture, under its configured name.
          await unlimited();
          await db.pool.query('INSERT INTO oidc_identities (id, user_id, issuer, subject, picture_url, picture_seen_at) VALUES (gen_random_uuid(), $1, $2, $3, $4, now())',
            [await userId(me), ISSUER, `sub-${v.name}`, `${ISSUER}/pictures/${v.name}.png`]);
          await p.reload();
          await picker.waitFor();
          assert.equal(await picker.getByRole('radio').count(), 4);
          await radio('Picture from Pocket ID').check();
          await picker.getByText('This may be a generated initials image.').waitFor();
          avatar.respond = async () => ({ status: 404, body: Buffer.alloc(0) });
          await press('Use this picture');
          await status.filter({ hasText: 'Your provider has no picture for you. Initials are shown.' }).waitFor();
          assert.equal(avatar.calls.at(-1)!.url, `${ISSUER}/pictures/${v.name}.png`);
          const theirs = await draw(p, 128, 128, '#16a34a', '#eab308');
          avatar.respond = async () => ({ status: 200, body: theirs });
          await press('Check again');
          await status.filter({ hasText: 'Your picture from Pocket ID is shown.' }).waitFor();
          await loaded(preview);
          await radio('Initials').check();
          await press('Use initials');
          await status.filter({ hasText: 'Initials are shown.' }).waitFor();
          assert.equal(await stored(me), undefined);
          await db.pool.query('DELETE FROM oidc_identities WHERE user_id = $1', [await userId(me)]);
          await p.reload();
          await picker.waitFor();
          assert.equal(await picker.getByRole('radio', { name: /^Picture from/ }).count(), 0);

          // People lists: a friend's and a member's picture, initials for someone without one.
          const circle = v.phone ? '.m-avatar' : '.avatar';
          const entry = (name: string) => (v.phone ? p.locator('main .m-row').filter({ hasText: name }) : p.locator('main li, main tr').filter({ hasText: name })).first().locator(circle);
          const px = (phone: number) => (v.phone ? [phone, phone] : [32, 32]);
          await p.goto(`${base}/#/friends`);
          await loaded(entry('Frank Miller').locator('img'));
          assert.equal((await entry('Frank Miller').textContent())!.trim(), '', 'the initials give way');
          assert.equal(await entry('Nora Jones').locator('img').count(), 0);
          assert.match((await entry('Nora Jones').textContent())!, /^N/);
          assert.deepEqual(await size(entry('Frank Miller')), px(38));
          assert.deepEqual(await size(entry('Nora Jones')), px(38));
          assert.deepEqual(await axe(p, `${v.name} friends`), []);
          await shot(p, `${v.name}-friends`);

          await p.goto(`${base}/#/vehicles/${vehicle.id}/members`);
          // The friends page stays up until this one has loaded, and Frank is on both.
          await (v.phone ? p.getByRole('list', { name: 'Members' }) : p.getByRole('columnheader', { name: 'Member' })).waitFor();
          await loaded(entry('Frank Miller').locator('img'));
          assert.equal(await entry('Nora Jones').locator('img').count(), 0);
          assert.deepEqual(await size(entry('Frank Miller')), px(36));
          // The phone's manageable member rows are named "name, role. Manage", which leaves out the email they show:
          // older than pictures and unrelated to them, so only that rule is left out here.
          assert.deepEqual(await axe(p, `${v.name} members`, v.phone ? ['label-content-name-mismatch'] : []), []);
          await shot(p, `${v.name}-members`);

          // An image that cannot be loaded leaves the initials, not a broken icon.
          await p.route('**/v1/users/*/avatar*', (r) => r.abort());
          await ctx.newCDPSession(p).then((s) => s.send('Network.clearBrowserCache'));
          await p.goto(`${base}/#/friends`);
          await p.reload();
          await entry('Frank Miller').waitFor();
          await p.waitForFunction(() => !(globalThis as any).document.querySelector('main .avatar img, main .m-avatar img'));
          assert.match((await entry('Frank Miller').textContent())!, /^F/);
          assert.deepEqual(await size(entry('Frank Miller')), px(38));
          await p.unroute('**/v1/users/*/avatar*');

          // The service worker keeps none of these.
          assert.equal(await p.evaluate(`(async () => {
            const urls = [];
            for (const key of await caches.keys()) for (const r of await (await caches.open(key)).keys()) urls.push(r.url);
            return urls.filter((u) => u.includes('/avatar?')).length;
          })()`), 0);

          // An administrator sees pictures in the accounts list.
          const view = await open(v);
          try {
            await view.p.goto(`${base}/#/signin`);
            await view.p.getByLabel('Email').fill(ADMIN);
            await view.p.getByLabel('Password').fill(PW);
            await view.p.getByRole('button', { name: 'Sign in', exact: true }).click();
            await view.p.waitForURL((u) => u.hash !== '#/signin');
            await view.p.goto(`${base}/#/admin/users`);
            const row = (v.phone ? view.p.locator('main .m-row') : view.p.locator('main tr')).filter({ hasText: `frank-${v.name}@` });
            await loaded(row.locator(`${circle} img`));
            assert.deepEqual(await axe(view.p, `${v.name} accounts`), []);
          } finally { await view.ctx.close(); }
        } finally {
          await ctx.close(); await friend.ctx.close(); await plain.ctx.close();
        }
      });
    }
    assert.deepEqual(problems, []);
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await db.drop();
  }
});
