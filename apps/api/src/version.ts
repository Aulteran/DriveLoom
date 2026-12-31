/** API contract version; must equal `info.version` in openapi/openapi.yaml (checked by a test). */
export const API_VERSION = '0.12.0';

const COMMIT = /^[0-9a-f]{7,40}$/i;
const ISO_DATE = /^(\d{4}-\d{2}-\d{2})(T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?Z)?$/;

/**
 * Which build is running, from the values the Docker image is built with.
 * Anything missing or malformed is null: a checkout or a hand-built image is
 * a development build, and arbitrary environment text is never echoed.
 */
export function buildInfo(env: Record<string, string | undefined>): { commit: string | null; build_date: string | null } {
  const commit = env['DRIVELOOM_BUILD_COMMIT'] ?? '';
  const date = env['DRIVELOOM_BUILD_DATE'] ?? '';
  const day = ISO_DATE.exec(date)?.[1];
  // Date.parse rolls 30 February over into March, so the day must survive the round trip.
  const real = day !== undefined && !Number.isNaN(Date.parse(day)) && new Date(day).toISOString().startsWith(day);
  return { commit: COMMIT.test(commit) ? commit.toLowerCase() : null, build_date: real ? date : null };
}
