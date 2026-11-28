-- Preserve submitted records before correction; no expiry or purge policy is introduced.
CREATE UNIQUE INDEX idx_employee_onboarding_package_identity
ON employee_onboarding_packages(business_id, user_id, id);

CREATE TABLE employee_onboarding_revisions (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  package_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  record_kind TEXT NOT NULL CHECK (record_kind IN ('item', 'i9')),
  file_url TEXT NOT NULL DEFAULT '',
  source_file_url TEXT NOT NULL DEFAULT '',
  encrypted_payload TEXT NOT NULL,
  payload_iv TEXT NOT NULL,
  payload_tag TEXT NOT NULL DEFAULT '',
  key_version TEXT NOT NULL,
  encryption_algorithm TEXT NOT NULL,
  corrected_at INTEGER NOT NULL,
  corrected_by TEXT NOT NULL,
  audit_id TEXT NOT NULL,
  UNIQUE (audit_id, record_kind, source_id),
  FOREIGN KEY (business_id, user_id, package_id)
    REFERENCES employee_onboarding_packages(business_id, user_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_employee_onboarding_revisions_packet
ON employee_onboarding_revisions(business_id, user_id, package_id, corrected_at DESC, id DESC);
CREATE INDEX idx_employee_onboarding_revisions_file
ON employee_onboarding_revisions(business_id, file_url);
CREATE INDEX idx_employee_onboarding_revisions_source_file
ON employee_onboarding_revisions(business_id, source_file_url);

CREATE INDEX idx_account_audit_logs_hr_employee
ON account_audit_logs(business_id, target_user_id, created_at DESC, id DESC);
CREATE INDEX idx_sensitive_audit_hr_employee
ON employee_sensitive_record_audit(business_id, user_id, created_at DESC, id DESC);

CREATE TRIGGER employee_onboarding_revision_source_guard
BEFORE INSERT ON employee_onboarding_revisions
WHEN (NEW.record_kind = 'item' AND NOT EXISTS (
  SELECT 1 FROM employee_onboarding_items WHERE id = NEW.source_id
    AND business_id = NEW.business_id AND user_id = NEW.user_id AND package_id = NEW.package_id
)) OR (NEW.record_kind = 'i9' AND NOT EXISTS (
  SELECT 1 FROM employee_i9_verifications WHERE id = NEW.source_id
    AND business_id = NEW.business_id AND user_id = NEW.user_id AND package_id = NEW.package_id
))
BEGIN SELECT RAISE(ABORT, 'Invalid HR correction source'); END;

CREATE TRIGGER employee_onboarding_revision_immutable
BEFORE UPDATE ON employee_onboarding_revisions
BEGIN SELECT RAISE(ABORT, 'HR correction history is read only'); END;
