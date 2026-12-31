-- Profile pictures. No row means initials; one image per person.
CREATE TABLE user_avatars (
  user_id uuid PRIMARY KEY REFERENCES users (id),
  source text NOT NULL CHECK (source IN ('upload','gravatar','provider')),
  content_type text CHECK (content_type IN ('image/jpeg','image/png','image/webp')),
  data bytea,
  version text,
  changed_at timestamptz NOT NULL,
  checked_at timestamptz,
  next_check_at timestamptz,
  CHECK ((data IS NULL) = (content_type IS NULL) AND (data IS NULL) = (version IS NULL)),
  CHECK (source <> 'upload' OR data IS NOT NULL)
);
CREATE INDEX user_avatars_due ON user_avatars (next_check_at) WHERE source <> 'upload';

-- Counts the person's own choices. A fetch that started before the latest choice
-- is discarded, so a late response cannot undo an opt-out (which leaves no row).
ALTER TABLE users ADD COLUMN avatar_seq integer NOT NULL DEFAULT 0;

ALTER TABLE oidc_identities
  ADD COLUMN picture_url text CHECK (char_length(picture_url) <= 2048),
  ADD COLUMN picture_seen_at timestamptz;
