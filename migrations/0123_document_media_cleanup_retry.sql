-- Retry only object deletions requested by the application; never scan the bucket.
CREATE TABLE document_media_cleanup_retries (
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE RESTRICT,
  object_key TEXT NOT NULL,
  queued_at INTEGER NOT NULL,
  next_attempt_at INTEGER NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  generation INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
  PRIMARY KEY (business_id, object_key),
  CHECK (substr(object_key, 1, length('businesses/' || business_id || '/')) = 'businesses/' || business_id || '/'),
  CHECK (substr(object_key, length('businesses/' || business_id || '/') + 1) GLOB 'documents/*'
    OR substr(object_key, length('businesses/' || business_id || '/') + 1) GLOB 'employee-onboarding/*'
    OR substr(object_key, length('businesses/' || business_id || '/') + 1) GLOB 'branding/*')
);
CREATE INDEX idx_document_media_cleanup_due
  ON document_media_cleanup_retries(next_attempt_at, business_id, object_key);
