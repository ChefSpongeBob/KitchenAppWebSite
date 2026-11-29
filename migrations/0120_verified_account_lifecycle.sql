-- Account erasure preserves the reference required by retained employer records.
-- No restaurant purge or automatic retention period is introduced.
ALTER TABLE users ADD COLUMN deleted_at INTEGER;
-- Device removal must not scan every restaurant's sessions for its foreign-key action.
CREATE INDEX idx_sessions_device_id ON sessions(device_id);
CREATE TRIGGER users_retired_identity_immutable
BEFORE UPDATE OF email, email_normalized, password_hash, display_name, is_active, deleted_at ON users
WHEN OLD.deleted_at IS NOT NULL AND (
  NEW.email IS NOT OLD.email OR NEW.email_normalized IS NOT OLD.email_normalized
  OR NEW.password_hash IS NOT NULL OR COALESCE(NEW.display_name, '') != ''
  OR NEW.is_active != 0 OR NEW.deleted_at IS NOT OLD.deleted_at
)
BEGIN SELECT RAISE(ABORT, 'Retired account identity cannot be reused'); END;

ALTER TABLE account_deletion_requests ADD COLUMN verification_token_hash TEXT;
ALTER TABLE account_deletion_requests ADD COLUMN requested_business_id TEXT REFERENCES businesses(id);
ALTER TABLE account_deletion_requests ADD COLUMN verification_expires_at INTEGER;
ALTER TABLE account_deletion_requests ADD COLUMN verification_sent_at INTEGER;
ALTER TABLE account_deletion_requests ADD COLUMN verified_user_id TEXT REFERENCES users(id);
ALTER TABLE account_deletion_requests ADD COLUMN verified_business_id TEXT REFERENCES businesses(id);
ALTER TABLE account_deletion_requests ADD COLUMN verified_account_proof TEXT;
ALTER TABLE account_deletion_requests ADD COLUMN identity_verified_at INTEGER;
ALTER TABLE account_deletion_requests ADD COLUMN fulfilled_at INTEGER;
ALTER TABLE account_deletion_requests ADD COLUMN fulfilled_by TEXT REFERENCES users(id);
ALTER TABLE account_deletion_requests ADD COLUMN fulfillment_receipt TEXT;
ALTER TABLE account_deletion_requests ADD COLUMN notice_status TEXT NOT NULL DEFAULT 'not_sent'
  CHECK (notice_status IN ('not_sent', 'accepted', 'failed'));

CREATE TABLE privacy_record_holds (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('user', 'workspace')),
  user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  business_id TEXT REFERENCES businesses(id) ON DELETE RESTRICT,
  reason_code TEXT NOT NULL CHECK (reason_code IN ('legal', 'dispute', 'retention_review')),
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  released_at INTEGER,
  released_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  CHECK ((scope = 'user' AND user_id IS NOT NULL AND business_id IS NULL)
    OR (scope = 'workspace' AND business_id IS NOT NULL AND user_id IS NULL))
);
CREATE INDEX idx_privacy_record_holds_user ON privacy_record_holds(user_id, released_at);
CREATE INDEX idx_privacy_record_holds_business ON privacy_record_holds(business_id, released_at);

CREATE TABLE business_ownership_transfers (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  from_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  to_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  token_hash TEXT,
  authority_proof TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'canceled', 'expired')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  accepted_at INTEGER,
  sent_at INTEGER,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  CHECK (from_user_id != to_user_id)
);
CREATE UNIQUE INDEX idx_ownership_transfer_pending
ON business_ownership_transfers(business_id, from_user_id) WHERE status = 'pending';
CREATE INDEX idx_ownership_transfer_recipient
ON business_ownership_transfers(to_user_id, status, created_at DESC, id);
CREATE INDEX idx_ownership_transfer_business
ON business_ownership_transfers(business_id, status, created_at DESC, id);
