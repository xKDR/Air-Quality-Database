-- One citation-request email per user, sent a few days after they first use their key (see src/citation.ts).

ALTER TABLE users ADD COLUMN citation_email_at TEXT;   -- when the citation email was accepted by the provider
ALTER TABLE users ADD COLUMN unsubscribed_at TEXT;     -- set from the unsubscribe link; no further non-essential email
ALTER TABLE users ADD COLUMN unsub_token TEXT;         -- random, identifies the user in the unsubscribe link

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_unsub_token ON users(unsub_token);
