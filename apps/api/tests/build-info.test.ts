// Which build is running: read from the image's environment, validated, and
// reported by the public /v1/version endpoint.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { systemRoutes } from '../src/application.ts';
import { API_VERSION, buildInfo } from '../src/version.ts';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const env = (commit?: string, date?: string) => ({ DRIVELOOM_BUILD_COMMIT: commit, DRIVELOOM_BUILD_DATE: date });

test('a valid commit and date are reported', () => {
  assert.deepEqual(buildInfo(env(SHA, '2026-12-31T08:30:00Z')), { commit: SHA, build_date: '2026-12-31T08:30:00Z' });
  assert.deepEqual(buildInfo(env('ABC1234', '2028-02-29')), { commit: 'abc1234', build_date: '2028-02-29' });
});

test('missing values are null', () => {
  for (const e of [{}, env(), env('', '')]) assert.deepEqual(buildInfo(e), { commit: null, build_date: null });
  assert.deepEqual(buildInfo(env(SHA)), { commit: SHA, build_date: null });
  assert.deepEqual(buildInfo(env(undefined, '2026-12-31')), { commit: null, build_date: '2026-12-31' });
});

test('malformed values are null, never echoed', () => {
  for (const commit of ['abc123', `${SHA}0`, 'not-a-commit', `${SHA}\n`, ' abc1234', '<script>', '${{ github.sha }}']) {
    assert.equal(buildInfo(env(commit)).commit, null, JSON.stringify(commit));
  }
  for (const date of ['yesterday', '31/12/2026', '2026-13-01', '2026-02-30', '2027-02-29', '2026-12-31T25:00:00Z', '2026-12-31 08:30', '2026-12-31T08:30:00+10:00', '2026-12-31\n']) {
    assert.equal(buildInfo(env(undefined, date)).build_date, null, JSON.stringify(date));
  }
});

test('/v1/version adds the build to the versions and nothing else', async () => {
  const pool = { query: async () => ({ rows: [{ v: 7 }] }) } as unknown as pg.Pool;
  const route = systemRoutes(pool).find((r) => r.path === '/v1/version')!;
  assert.equal(route.auth, 'none');
  const get = async () => (await route.handler({} as never)).body;
  const before = { ...process.env };
  try {
    Object.assign(process.env, env(SHA, '2026-12-31'));
    assert.deepEqual(await get(), { server: '0.0.0', api: API_VERSION, schema: 7, commit: SHA, build_date: '2026-12-31' });
    delete process.env['DRIVELOOM_BUILD_COMMIT'];
    process.env['DRIVELOOM_BUILD_DATE'] = 'soon';
    assert.deepEqual(await get(), { server: '0.0.0', api: API_VERSION, schema: 7, commit: null, build_date: null });
  } finally {
    for (const k of ['DRIVELOOM_BUILD_COMMIT', 'DRIVELOOM_BUILD_DATE']) {
      if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k];
    }
  }
});
