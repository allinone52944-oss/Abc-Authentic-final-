CREATE TABLE telegram_account_links (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  invite_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  telegram_member_id BIGINT UNIQUE,
  verified_at TIMESTAMPTZ
);

ALTER TABLE users ADD COLUMN telegram_verified_at TIMESTAMPTZ;
