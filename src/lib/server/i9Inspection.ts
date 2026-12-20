import { strToU8, zipSync } from 'fflate/browser';
import { csvEscape } from '#lib/server/csv.ts';
import { commitHrFileWrite, readHrFileAuthority } from '#lib/server/hrFileWrites.ts';
import { i9ActorIdentitySql, prepareI9ActorEvidence, readI9AuditIdentity, type I9UploadEvidence } from '#lib/server/i9AuditEvidence.ts';

type DB = App.RuntimeEnv['DB'];
type DocumentRow = [string, string, string, number | null, number, number, string | null];
type CopyRow = [string, string, string, string, number, string | null];
type AuditRow = [string, string, string | null, string | null, number, string, string | null];
const MAX_DOCUMENTS = 50;
const MAX_COPIES = 50;
const MAX_AUDIT = 2000;
const MAX_FILE_BYTES = 15 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
const documentProof = `SELECT json_group_array(json_array(id,file_url,file_name,submitted_at,created_at,updated_at,i9_upload_audit_id)) AS proof
  FROM (SELECT id,file_url,file_name,submitted_at,created_at,updated_at,i9_upload_audit_id FROM employee_compliance_documents
    WHERE business_id = ? AND user_id = ? AND document_type = 'i9_direct' AND onboarding_item_id IS NULL
      AND (? IS NULL OR id = ?) ORDER BY created_at,id LIMIT 51)`;
const copyProof = `SELECT json_group_array(json_array(id,verification_id,file_url,file_name,uploaded_at,uploaded_by)) AS proof
  FROM (SELECT c.id,c.verification_id,c.file_url,c.file_name,c.uploaded_at,c.uploaded_by
    FROM employee_i9_document_copies c JOIN employee_i9_verifications v
      ON v.id = c.verification_id AND v.business_id = c.business_id AND v.user_id = c.user_id
    WHERE c.business_id = ? AND c.user_id = ? AND v.status = 'verified'
    ORDER BY c.uploaded_at,c.id LIMIT 51)`;
const auditProof = `SELECT json_group_array(json_array(id,action,actor_user_id,actor_name,created_at,metadata_json,i9_evidence_json)) AS proof FROM (
  SELECT a.id,a.action,a.actor_user_id,u.display_name AS actor_name,a.created_at,a.metadata_json,a.i9_evidence_json
  FROM employee_sensitive_record_audit a LEFT JOIN users u ON u.id = a.actor_user_id
  WHERE a.business_id = ? AND a.user_id = ? AND (a.action GLOB 'employee_i9_*' OR a.i9_evidence_json IS NOT NULL
    OR (a.action = 'employee_onboarding_media_read' AND json_extract(CASE WHEN json_valid(a.metadata_json)
      THEN a.metadata_json ELSE '{}' END, '$.recordKind') = 'direct_i9')
    OR (a.action = 'employee_onboarding_page_read' AND json_extract(CASE WHEN json_valid(a.metadata_json)
      THEN a.metadata_json ELSE '{}' END, '$.view') = 'employee_record' AND json_extract(CASE WHEN json_valid(a.metadata_json)
      THEN a.metadata_json ELSE '{}' END, '$.section') = 'documents'))
  ORDER BY a.created_at,a.id LIMIT 2001)`;
const selectedUploadProof = `SELECT json_group_array(json_array(id,action,actor_user_id,actor_name,created_at,metadata_json,i9_evidence_json)) AS proof FROM (
  SELECT a.id,a.action,a.actor_user_id,u.display_name AS actor_name,a.created_at,a.metadata_json,a.i9_evidence_json
  FROM employee_sensitive_record_audit a LEFT JOIN users u ON u.id = a.actor_user_id
  WHERE a.business_id = ? AND a.user_id = ? AND a.id = ?)`;
const csv = (rows: unknown[][]) => '\uFEFF' + rows.map(row => row.map(csvEscape).join(',')).join('\r\n') + '\r\n';
const timestamp = (value: number | null) => value ? new Date(value * 1000).toISOString() : '';

function documentKey(url: string, businessId: string) {
  const prefix = '/api/documents/media/';
  if (!url.startsWith(prefix)) return null;
  try {
    const key = url.slice(prefix.length).split('/').map(decodeURIComponent).join('/');
    return key.startsWith(`businesses/${businessId}/employee-onboarding/`) && !key.includes('..') && !key.includes('\\') ? key : null;
  } catch { return null; }
}

function copyExtension(key: string, bytes: Uint8Array) {
  const extension = key.slice(key.lastIndexOf('.') + 1).toLowerCase();
  const ascii = (start: number, length: number) => String.fromCharCode(...bytes.subarray(start, start + length));
  const starts = (...signature: number[]) => signature.every((value, index) => bytes[index] === value);
  if (extension === 'pdf' && ascii(0, 5) === '%PDF-') return 'pdf';
  if (extension === 'png' && starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'png';
  if ((extension === 'jpg' || extension === 'jpeg') && starts(0xff, 0xd8, 0xff)) return 'jpg';
  if (extension === 'webp' && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') return 'webp';
  if (extension === 'gif' && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return 'gif';
  return null;
}

export async function createI9InspectionExport(locals: App.Locals, request: Request, userId: string, selectedId: string | null) {
  try { return await createI9InspectionExportChecked(locals, request, userId, selectedId); }
  catch { return { status: 503 as const }; }
}

async function createI9InspectionExportChecked(locals: App.Locals, request: Request, userId: string, selectedId: string | null) {
  const db: DB | undefined = locals.DB, businessId = locals.businessId;
  if (!db || !businessId || !locals.userId || !locals.sessionId) return { status: 401 as const };
  if (!userId || userId.length > 128 || (selectedId !== null && (!selectedId || selectedId.length > 128))) return { status: 400 as const };
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'records', userId);
  if (!authority) return { status: 403 as const };
  const membership = await db.prepare('SELECT 1 FROM business_users WHERE business_id = ? AND user_id = ?')
    .bind(businessId, userId).first();
  if (!membership) return { status: 404 as const };
  const bucket = locals.env.DOC_MEDIA;
  if (!bucket) return { status: 503 as const };
  const documents = await db.prepare(documentProof).bind(businessId, userId, selectedId, selectedId).first<{ proof: string }>();
  if (!documents || typeof documents.proof !== 'string') return { status: 503 as const };
  const rows = JSON.parse(documents.proof) as DocumentRow[];
  const copies = selectedId ? null : await db.prepare(copyProof).bind(businessId, userId).first<{ proof: string }>();
  if (!selectedId && (!copies || typeof copies.proof !== 'string')) return { status: 503 as const };
  const copyRows = copies ? JSON.parse(copies.proof) as CopyRow[] : [];
  if (selectedId && !rows.length) return { status: 404 as const };
  if (!rows.length && !copyRows.length) return { status: 404 as const };
  if (rows.length > MAX_DOCUMENTS || copyRows.length > MAX_COPIES) return { status: 413 as const };
  // Individual downloads verify the linked upload evidence without loading an unrelated, potentially huge history.
  const activitySql = selectedId ? selectedUploadProof : auditProof;
  const activityValues = selectedId ? [businessId, userId, rows[0][6]] : [businessId, userId];
  const activity = await db.prepare(activitySql).bind(...activityValues).first<{ proof: string }>();
  if (!activity || typeof activity.proof !== 'string') return { status: 503 as const };
  const audit = JSON.parse(activity.proof) as AuditRow[];
  if (audit.length > MAX_AUDIT) return { status: 413 as const };
  const files: Record<string, Uint8Array> = {};
  const index: unknown[][] = [['Record ID', 'Uploaded file name', 'Uploaded at UTC', 'Archive file', 'SHA-256', 'Upload checksum']];
  const copyIndex: unknown[][] = [['Copy ID', 'Verification ID', 'Uploaded file name', 'Uploaded at UTC', 'Archive file', 'Exported bytes SHA-256', 'Upload checksum']];
  let total = 0;
  try {
    const evidenceByDocument = new Map<string, { eventId: string; evidence: I9UploadEvidence }>();
    const auditRows: unknown[][] = [];
    for (const [id, action, actor, name, time, details, encrypted] of audit) {
      let identity: Awaited<ReturnType<typeof readI9AuditIdentity>> | null = null;
      if (encrypted) {
        identity = await readI9AuditIdentity(locals.env, businessId, userId, id, encrypted, action, actor, time, details);
        if (identity.upload) {
          if (evidenceByDocument.has(identity.upload.documentId)) return { status: 503 as const };
          evidenceByDocument.set(identity.upload.documentId, { eventId: id, evidence: identity.upload });
        }
      }
      auditRows.push([id, action, identity?.actorId ?? actor, identity?.actorName || name,
        identity?.actorEmail ?? '', timestamp(time), details]);
    }
    for (let i = 0; i < rows.length; i++) {
      const [id, url, name, submitted, created, , expectedAuditId] = rows[i];
      const key = documentKey(url, businessId);
      if (!key) return { status: 503 as const };
      const object = await bucket.get(key);
      if (!object || object.size <= 0) return { status: 503 as const };
      if (object.size > MAX_FILE_BYTES || total + object.size > MAX_FILE_BYTES) return { status: 413 as const };
      const bytes = new Uint8Array(await object.arrayBuffer());
      if (bytes.length !== object.size || new TextDecoder().decode(bytes.subarray(0, 5)) !== '%PDF-') return { status: 503 as const };
      total += bytes.length;
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      const hash = Array.from(digest, value => value.toString(16).padStart(2, '0')).join('');
      const recorded = evidenceByDocument.get(id);
      if ((expectedAuditId && (!recorded || recorded.eventId !== expectedAuditId)) ||
          (recorded && (recorded.eventId !== expectedAuditId || recorded.evidence.sha256 !== hash))) return { status: 503 as const };
      const path = `forms/i9-${String(i + 1).padStart(3, '0')}.pdf`;
      files[path] = bytes;
      index.push([id, name, timestamp(submitted ?? created), path, hash, recorded ? 'Matched' : 'Not recorded']);
    }
    if (!selectedId) {
      for (let i = 0; i < copyRows.length; i++) {
        const [id, verificationId, url, name, uploaded] = copyRows[i];
        const key = documentKey(url, businessId);
        if (!key) return { status: 503 as const };
        const object = await bucket.get(key);
        if (!object || object.size <= 0) return { status: 503 as const };
        if (object.size > MAX_FILE_BYTES || total + object.size > MAX_FILE_BYTES) return { status: 413 as const };
        const bytes = new Uint8Array(await object.arrayBuffer());
        if (bytes.length !== object.size) return { status: 503 as const };
        const extension = copyExtension(key, bytes);
        if (!extension) return { status: 503 as const };
        total += bytes.length;
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        const hash = Array.from(digest, value => value.toString(16).padStart(2, '0')).join('');
        const path = `copies/i9-copy-${String(i + 1).padStart(3, '0')}.${extension}`;
        files[path] = bytes;
        copyIndex.push([id, verificationId, name, timestamp(uploaded), path, hash, 'Not recorded at upload']);
      }
      files['identity-copies.csv'] = strToU8(csv(copyIndex));
    }
    files['index.csv'] = strToU8(csv(index));
    files['activity.csv'] = strToU8(csv([
      ['Event ID', 'Action', 'Actor ID', 'Actor name', 'Actor account when recorded', 'Time UTC', 'Details'],
      ...auditRows
    ]));
    files['read-me.txt'] = strToU8(selectedId
      ? 'This archive contains one direct-uploaded I-9 PDF and, if recorded, its upload event. It does not include the full activity history, other documents or identity copies. This export is recorded separately. Where recorded, the upload checksum is compared with the exported bytes. Older uploads may not have a recorded checksum. A matching checksum does not prove a form is complete, authentic, or legally compliant.'
      : 'This archive contains direct-uploaded I-9 PDFs, retained I-9 document copies and selected related activity for one employee. Other documents and the full activity history are not included. Identity-copy SHA-256 values are calculated during export; upload-time checksums are not recorded for those copies. This export is recorded separately. A matching direct-I-9 upload checksum does not prove a form is complete, authentic, or legally compliant.');
    const archive = zipSync(files, { level: 0 });
    if (archive.byteLength > MAX_ARCHIVE_BYTES) return { status: 413 as const };
    const eventId = crypto.randomUUID(), now = Math.floor(Date.now() / 1000);
    const metadata = { recordCount: rows.length, retainedCopyCount: copyRows.length, selectedId };
    const actorEvidence = await prepareI9ActorEvidence(db, locals.env, businessId, userId, authority.actor,
      eventId, 'employee_i9_records_exported', now, JSON.stringify(metadata));
    const outcome = await commitHrFileWrite(db, request, authority, {
      sessionId: locals.sessionId, createdAt: now, action: 'employee_i9_records_exported', targetUserId: userId,
      metadata,
      condition: `(SELECT proof FROM (${documentProof})) IS ?${selectedId ? '' : ` AND (SELECT proof FROM (${copyProof})) IS ?`} AND (SELECT proof FROM (${activitySql})) IS ?
        AND EXISTS (SELECT 1 FROM business_users WHERE business_id = ? AND user_id = ?) AND (${i9ActorIdentitySql}) IS ?`,
      values: [businessId, userId, selectedId, selectedId, documents.proof,
        ...(selectedId ? [] : [businessId, userId, copies!.proof]), ...activityValues, activity.proof,
        businessId, userId, authority.actor, actorEvidence.proof],
      writes: id => [db.prepare(`INSERT INTO employee_sensitive_record_audit
        (id,business_id,user_id,actor_user_id,action,ip_hash,user_agent_hash,metadata_json,created_at,i9_evidence_json)
        SELECT ?,business_id,target_user_id,actor_user_id,action,ip_hash,user_agent_hash,metadata_json,created_at,?
        FROM account_audit_logs WHERE id = ?`).bind(eventId, actorEvidence.encrypted, id)]
    });
    return outcome === 'saved' ? { status: 200 as const, archive } : { status: outcome === 'changed' ? 409 as const : 503 as const };
  } catch {
    return { status: 503 as const };
  }
}
