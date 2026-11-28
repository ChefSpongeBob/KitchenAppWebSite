import { encryptSensitiveJsonPayload, decryptSensitiveJsonPayload } from '#lib/server/sensitive.ts';
import { hrFileWriteGuard } from '#lib/server/hrFileWrites.ts';

type DB = App.RuntimeEnv['DB'];
export type HrRevision = {
  id: string; business_id: string; user_id: string; package_id: string; source_id: string;
  record_kind: 'item' | 'i9'; file_url: string; source_file_url: string;
  corrected_at: number; corrected_by: string;
};
type StoredRevision = HrRevision & {
  encrypted_payload: string; payload_iv: string; key_version: string; encryption_algorithm: string;
};

const context = (row: Pick<HrRevision, 'business_id' | 'user_id' | 'id' | 'package_id' | 'record_kind'>) => ({
  businessId: row.business_id, userId: row.user_id, recordScope: 'onboarding_correction',
  recordType: `${row.package_id}:${row.record_kind}:${row.id}`
});

export async function prepareHrRevision(db: DB, env: Partial<App.RuntimeEnv> | undefined,
  row: Omit<HrRevision, 'id' | 'corrected_at' | 'corrected_by'>, snapshot: Record<string, unknown>,
  actor: string, now: number, auditId: string) {
  const revision = { ...row, id: crypto.randomUUID() };
  const encrypted = await encryptSensitiveJsonPayload(env, snapshot, context(revision));
  return db.prepare(`INSERT INTO employee_onboarding_revisions
    (id, business_id, user_id, package_id, source_id, record_kind, file_url, source_file_url,
      encrypted_payload, payload_iv, payload_tag, key_version, encryption_algorithm,
      corrected_at, corrected_by, audit_id)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${hrFileWriteGuard}`)
    .bind(revision.id, row.business_id, row.user_id, row.package_id, row.source_id, row.record_kind,
      row.file_url, row.source_file_url, encrypted.encryptedPayload, encrypted.payloadIv,
      encrypted.payloadTag, encrypted.keyVersion, encrypted.encryptionAlgorithm, now, actor, auditId, auditId);
}

// The caller must authorize the employee and audit the read before returning this data.
export async function loadHrRevision(db: DB, env: Partial<App.RuntimeEnv> | undefined,
  businessId: string, userId: string, packageId: string, id: string) {
  const row = await db.prepare(`SELECT * FROM employee_onboarding_revisions
    WHERE business_id = ? AND user_id = ? AND package_id = ? AND id = ?`)
    .bind(businessId, userId, packageId, id).first<StoredRevision>();
  if (!row) return null;
  const snapshot = await decryptSensitiveJsonPayload(env, row, context(row));
  if (snapshot?.vault && typeof snapshot.vault === 'object') {
    const vault = snapshot.vault as StoredRevision & { record_scope: string; record_type: string };
    const payload = await decryptSensitiveJsonPayload(env, vault, { businessId, userId,
      recordScope: vault.record_scope, recordType: vault.record_type });
    snapshot.record = { ...(snapshot.record as Record<string, unknown>), form_payload: payload };
  }
  if (snapshot) delete snapshot.vault;
  return snapshot ? { revision: { id: row.id, record_kind: row.record_kind, corrected_at: row.corrected_at,
    corrected_by: row.corrected_by, file_url: row.file_url, source_file_url: row.source_file_url }, snapshot } : null;
}

export async function listHrRevisions(db: DB, businessId: string, userId: string, packageId: string, offset = 0) {
  const rows = await db.prepare(`SELECT id, record_kind, corrected_at, corrected_by, file_url, source_file_url
    FROM employee_onboarding_revisions WHERE business_id = ? AND user_id = ? AND package_id = ?
    ORDER BY corrected_at DESC, id DESC LIMIT 51 OFFSET ?`)
    .bind(businessId, userId, packageId, offset).all<Pick<HrRevision,
      'id' | 'record_kind' | 'corrected_at' | 'corrected_by' | 'file_url' | 'source_file_url'>>();
  return { rows: (rows.results ?? []).slice(0, 50), hasMore: (rows.results?.length ?? 0) > 50 };
}
