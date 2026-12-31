// Profile picture routes. Sessions only: API keys can neither see nor change pictures.
import type { AuthContext } from '../auth/context.ts';
import type { RawBody, Route } from '../http/app.ts';
import { HttpProblem } from '../http/problem.ts';
import { invalid, obj } from '../http/validate.ts';
import { requireSessionPrincipal } from '../identity.ts';
import { isUuid } from '../ids.ts';
import { MAX_IMAGE_BYTES } from '../vehicles/images.ts';
import { chooseAvatar, uploadAvatar, viewAvatar } from './service.ts';

export function avatarRoutes(ctx: AuthContext): Route[] {
  return [
    { method: 'GET', path: '/v1/users/:userId/avatar', async handler(r) {
      const p = requireSessionPrincipal(r.ctx);
      const userId = r.params['userId'];
      const picture = isUuid(userId) ? await viewAvatar(ctx, p, userId) : null;
      // One answer for no picture, no permission and no such person.
      if (!picture) throw new HttpProblem(404, 'avatar_not_found', 'No profile picture');
      return {
        status: 200, raw: { data: picture.data, contentType: picture.contentType },
        headers: { 'cache-control': r.query.has('v') ? 'private, max-age=86400' : 'private, no-cache', 'content-security-policy': "default-src 'none'; sandbox", 'content-disposition': 'inline' },
      };
    } },
    { method: 'PUT', path: '/v1/auth/avatar/image', rawBody: { types: ['image/jpeg', 'image/png', 'image/webp'], maxBytes: MAX_IMAGE_BYTES }, async handler(r) {
      return { status: 200, body: await uploadAvatar(ctx, requireSessionPrincipal(r.ctx), (r.body as RawBody).data) };
    } },
    { method: 'PUT', path: '/v1/auth/avatar', async handler(r) {
      const p = requireSessionPrincipal(r.ctx);
      const { source } = obj(r.body, ['source']);
      if (source !== 'none' && source !== 'gravatar' && source !== 'provider') throw invalid("source must be 'none', 'gravatar' or 'provider'.");
      return { status: 200, body: await chooseAvatar(ctx, p, source) };
    } },
  ];
}
