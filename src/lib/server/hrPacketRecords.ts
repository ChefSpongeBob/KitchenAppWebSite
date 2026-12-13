import { loadEmployeeOnboarding } from '#lib/server/admin.ts';
import { listHrRevisions, loadHrRevision } from '#lib/server/hrRecordHistory.ts';
import { readHrFileAuthority, commitHrFileWrite, liveHrSessionSql } from '#lib/server/hrFileWrites.ts';

type DB = App.RuntimeEnv['DB'];
export type HrPacketActivity = {
  id: string; action: string; actor_user_id: string | null; actor_name: string | null;
  created_at: number; packet_id: string | null;
};
export const hrRecordPageOffset = (value: string | null) => {
  if (value === null) return 0;
  if (!/^\d{1,3}$/.test(value)) return null;
  return Number(value) * 50;
};

export async function listEmployeeHrPackets(db: DB, businessId: string, userId: string, offset: number) {
  const rows = await db.prepare(`SELECT id, status, COALESCE(version, 1) AS version, sent_at, approved_at
    FROM employee_onboarding_packages WHERE business_id = ? AND user_id = ?
    ORDER BY COALESCE(version, 1) DESC, updated_at DESC, id DESC LIMIT 51 OFFSET ?`)
    .bind(businessId, userId, offset).all<{ id: string; status: string; version: number; sent_at: number; approved_at: number | null }>();
  return { rows: (rows.results ?? []).slice(0, 50), hasMore: (rows.results?.length ?? 0) > 50 };
}

async function packetActivity(db: DB, businessId: string, userId: string, packageId: string, offset: number) {
  const packageField = `json_extract(CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END, '$.packageId')`;
  const rows = await db.prepare(`WITH changes AS (
    SELECT id, action, actor_user_id, created_at, ${packageField} AS packet_id FROM account_audit_logs
    WHERE business_id = ?1 AND target_user_id = ?2 AND ${packageField} = ?3
      AND (action LIKE 'employee_onboarding_%' OR action LIKE 'employee_i9_%' OR action LIKE 'employee_hr_%')
    ORDER BY created_at DESC, id DESC LIMIT ?4
  ), reads AS (
    SELECT id, action, actor_user_id, created_at, ${packageField} AS packet_id FROM employee_sensitive_record_audit
    WHERE business_id = ?1 AND user_id = ?2 AND substr(action, -5) = '_read'
      AND action <> 'employee_hr_packet_record_read' AND (${packageField} = ?3 OR ${packageField} IS NULL)
      AND json_extract(CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END, '$.recordKind') IS NOT 'direct_i9'
    ORDER BY created_at DESC, id DESC LIMIT ?4
  ), activity AS (SELECT * FROM changes UNION ALL SELECT * FROM reads)
  SELECT a.*, u.display_name AS actor_name FROM activity a LEFT JOIN users u ON u.id = a.actor_user_id
  ORDER BY a.created_at DESC, a.id DESC LIMIT 51 OFFSET ?5`)
    .bind(businessId, userId, packageId, offset + 51, offset).all<HrPacketActivity>();
  return { rows: (rows.results ?? []).slice(0, 50), hasMore: (rows.results?.length ?? 0) > 50 };
}

// Reject a mixed-version read if the packet, files or correction history changes while loading.
const packetProofSql = `SELECT json_array(p.status, p.updated_at, p.locked_at,
  (SELECT json_group_array(json_array(id, status, file_url, source_file_url, signed_name, form_payload,
    submitted_at, reviewed_at, reviewed_by, manager_note)) FROM (SELECT * FROM employee_onboarding_items
    WHERE business_id = p.business_id AND user_id = p.user_id AND package_id = p.id ORDER BY id)),
  (SELECT json_group_array(json_array(id, status, document_selection, employee_first_day, examined_at,
    verifier_user_id, verifier_name, verifier_title, attested_at, completed_i9_file_url, updated_at))
    FROM (SELECT * FROM employee_i9_verifications WHERE business_id = p.business_id
      AND user_id = p.user_id AND package_id = p.id ORDER BY id)),
  (SELECT json_group_array(json_array(c.id, c.file_url)) FROM employee_i9_document_copies c
    JOIN employee_i9_verifications v ON v.id = c.verification_id AND v.business_id = c.business_id AND v.user_id = c.user_id
    WHERE v.business_id = p.business_id AND v.user_id = p.user_id AND v.package_id = p.id),
  (SELECT json_group_array(id) FROM (SELECT id FROM employee_onboarding_revisions
    WHERE business_id = p.business_id AND user_id = p.user_id AND package_id = p.id ORDER BY id)),
  (SELECT json_group_array(json_array(id, encrypted_payload, payload_iv, key_version, encryption_algorithm))
    FROM (SELECT * FROM employee_sensitive_record_vault WHERE business_id = p.business_id AND user_id = p.user_id ORDER BY id)),
  (SELECT json_group_array(json_array(id, encrypted_payload, payload_iv, key_version, encryption_algorithm))
    FROM (SELECT * FROM employee_onboarding_sensitive_snapshots WHERE business_id = p.business_id
      AND user_id = p.user_id AND package_id = p.id ORDER BY id))
) AS proof FROM employee_onboarding_packages p WHERE p.business_id = ? AND p.user_id = ? AND p.id = ?`;

export async function readEmployeeHrPacket(locals: App.Locals, request: Request, userId: string,
  packageId: string, revisionId?: string, offset = 0, exporting = false) {
  const db = locals.DB, businessId = locals.businessId;
  if (!db || !businessId || !locals.userId || !locals.sessionId) return { status: 401 as const };
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'records', userId);
  if (!authority) return { status: 403 as const };
  const bounds = await db.prepare(`SELECT COUNT(*) AS n FROM employee_onboarding_items
    WHERE business_id = ? AND user_id = ? AND package_id = ?`).bind(businessId, userId, packageId).first<{ n: number }>();
  if ((bounds?.n ?? 0) > 200) return { status: 413 as const };
  const before = await db.prepare(packetProofSql).bind(businessId, userId, packageId).first<{ proof: string }>();
  if (!before) return { status: 404 as const };
  const packet = await loadEmployeeOnboarding(db, userId, businessId, { env: locals.env,
    actorUserId: locals.userId, actorSessionId: locals.sessionId, packageId });
  const corrections = await listHrRevisions(db, businessId, userId, packageId, offset);
  const selected = revisionId ? await loadHrRevision(db, locals.env, businessId, userId, packageId, revisionId) : null;
  if (revisionId && !selected) return { status: 404 as const };
  const activity = await packetActivity(db, businessId, userId, packageId, offset);
  const outcome = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId,
    action: exporting ? 'employee_hr_packet_summary_exported' : 'employee_hr_packet_record_read', targetUserId: userId,
    metadata: { packageId, revisionId: revisionId ?? null, offset },
    condition: `(SELECT proof FROM (${packetProofSql})) IS ? AND ${liveHrSessionSql}`,
    values: [businessId, userId, packageId, before.proof, locals.sessionId, authority.actor],
    writes: id => [db.prepare(`INSERT INTO employee_sensitive_record_audit
      (id, business_id, user_id, actor_user_id, action, ip_hash, user_agent_hash, metadata_json, created_at)
      SELECT ?, business_id, target_user_id, actor_user_id, action, ip_hash, user_agent_hash, metadata_json, created_at
      FROM account_audit_logs WHERE id = ?`).bind(crypto.randomUUID(), id)]
  });
  if (outcome !== 'saved') return { status: outcome === 'changed' ? 409 as const : 503 as const };
  return { status: 200 as const, packet, corrections, selected, activity };
}
