ALTER TABLE telegram_account_links ADD COLUMN verified_chat_id TEXT;

CREATE TABLE telegram_join_invites (
  invite_hash TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX telegram_join_invites_expiry_idx ON telegram_join_invites (expires_at);
