// The one rule for who may see a profile picture, as SQL, so the image route and
// every people list agree: the person themselves, an instance administrator, an
// accepted friend, or someone sharing a vehicle. API keys see none.
import type { Principal } from '../identity.ts';

/** Values for the `viewer` and `admin` placeholders. A null viewer matches nobody. */
export const viewerParams = (p: Principal): [string | null, boolean] => (p.kind === 'session' ? [p.userId, p.instanceRole === 'admin'] : [null, false]);

/** Condition over `user_avatars a` joined to `users s`. The arguments are SQL placeholders such as `$2`. */
export const visibleWhere = (viewer: string, admin: string): string => `s.status = 'active' AND a.data IS NOT NULL AND (
  a.user_id = ${viewer}::uuid OR ${admin}::boolean
  OR EXISTS (SELECT 1 FROM friendships vf WHERE vf.status = 'accepted' AND ((vf.requester_id = ${viewer}::uuid AND vf.addressee_id = a.user_id) OR (vf.addressee_id = ${viewer}::uuid AND vf.requester_id = a.user_id)))
  OR EXISTS (SELECT 1 FROM vehicle_members v1 JOIN vehicle_members v2 ON v2.vehicle_id = v1.vehicle_id WHERE v1.user_id = ${viewer}::uuid AND v2.user_id = a.user_id))`;

/** Expression: the picture version of the user `subject` (an SQL expression), or NULL when the viewer may not see one. */
export const avatarVersionSql = (subject: string, viewer: string, admin: string): string =>
  `(SELECT a.version FROM user_avatars a JOIN users s ON s.id = a.user_id WHERE a.user_id = ${subject} AND ${visibleWhere(viewer, admin)})`;
