-- Encrypted evidence is attached to the existing tenant-scoped I-9 audit event.
ALTER TABLE employee_sensitive_record_audit ADD COLUMN i9_evidence_json TEXT;
ALTER TABLE employee_compliance_documents ADD COLUMN i9_upload_audit_id TEXT;
