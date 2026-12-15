import { strToU8, zipSync } from 'fflate/browser';
import { csvEscape } from '#lib/server/csv.ts';
import { commitHrFileWrite, readHrFileAuthority } from '#lib/server/hrFileWrites.ts';
import { i9ActorIdentitySql, prepareI9ActorEvidence, readI9AuditIdentity } from '#lib/server/i9AuditEvidence.ts';
import { decryptSensitiveJsonPayload, encryptSensitiveJsonPayload, isSensitiveEncryptionConfigured } from '#lib/server/sensitive.ts';

type Cursor = { upper: number; beforeTime: number | null; beforeId: string | null };
type AuditRow = [string, string, string | null, string | null, number, string, string | null];
const PAGE_SIZE = 200;
const activityProof = `SELECT json_group_array(json_array(id,action,actor_user_id,actor_name,created_at,metadata_json,i9_evidence_json)) AS proof FROM (
  SELECT a.id,a.action,a.actor_user_id,u.display_name AS actor_name,a.created_at,a.metadata_json,a.i9_evidence_json
  FROM employee_sensitive_record_audit a LEFT JOIN users u ON u.id = a.actor_user_id
  WHERE a.business_id = ? AND a.user_id = ? AND a.rowid <= ?
    AND (? IS NULL OR a.created_at < ? OR (a.created_at = ? AND a.id < ?))
    AND (a.action GLOB 'employee_i9_*' OR a.i9_evidence_json IS NOT NULL
      OR (a.action = 'employee_onboarding_media_read' AND json_extract(CASE WHEN json_valid(a.metadata_json)
        THEN a.metadata_json ELSE '{}' END, '$.recordKind') = 'direct_i9')
      OR (a.action = 'employee_onboarding_page_read' AND json_extract(CASE WHEN json_valid(a.metadata_json)
        THEN a.metadata_json ELSE '{}' END, '$.view') = 'employee_record' AND json_extract(CASE WHEN json_valid(a.metadata_json)
        THEN a.metadata_json ELSE '{}' END, '$.section') = 'documents'))
  ORDER BY a.created_at DESC,a.id DESC LIMIT 201)`;

const context = (businessId: string, userId: string, actor: string) => ({
  businessId, userId, recordScope: 'i9_activity_cursor', recordType: actor
});

async function sealCursor(env: Partial<App.RuntimeEnv>, businessId: string, userId: string, actor: string, cursor: Cursor) {
  const bytes = new TextEncoder().encode(JSON.stringify(cursor));
  const encoded = btoa(String.fromCharCode(...bytes));
  if (encoded.length > 512) throw new Error('Invalid cursor');
  // The encrypted, fixed-size cursor keeps the database-wide snapshot boundary private.
  const value = await encryptSensitiveJsonPayload(env, { data: encoded, padding: '0'.repeat(512 - encoded.length) },
    context(businessId, userId, actor));
  return btoa(JSON.stringify({ p: value.encryptedPayload, i: value.payloadIv,
    v: value.keyVersion, a: value.encryptionAlgorithm })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function openCursor(env: Partial<App.RuntimeEnv>, businessId: string, userId: string, actor: string, value: string) {
  if (!/^[A-Za-z0-9_-]{1,2048}$/.test(value)) throw new Error('Invalid cursor');
  const encoded = value.replace(/-/g, '+').replace(/_/g, '/');
  const envelope = JSON.parse(atob(encoded + '='.repeat((4 - encoded.length % 4) % 4))) as { p: string; i: string; v: string; a: string };
  const payload = await decryptSensitiveJsonPayload<{ data: string; padding: string }>(env, { encrypted_payload: envelope.p, payload_iv: envelope.i,
    key_version: envelope.v, encryption_algorithm: envelope.a }, context(businessId, userId, actor));
  if (!payload || typeof payload.data !== 'string' || typeof payload.padding !== 'string' ||
      payload.data.length + payload.padding.length !== 512 || !/^0*$/.test(payload.padding)) throw new Error('Invalid cursor');
  const binary = atob(payload.data);
  const state = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, char => char.charCodeAt(0)))) as Cursor;
  if (!state || !Number.isSafeInteger(state.upper) || state.upper < 0 ||
      !(state.beforeTime === null || (Number.isSafeInteger(state.beforeTime) && state.beforeTime >= 0)) ||
      !(state.beforeId === null || (typeof state.beforeId === 'string' && state.beforeId.length > 0 && state.beforeId.length <= 128)) ||
      (state.beforeTime === null) !== (state.beforeId === null)) throw new Error('Invalid cursor');
  return state;
}

export async function readI9ActivityPage(locals: App.Locals, request: Request, userId: string, cursor: string, download = false) {
  try { return await readI9ActivityPageChecked(locals, request, userId, cursor, download); }
  catch { return { status: 503 as const }; }
}

async function readI9ActivityPageChecked(locals: App.Locals, request: Request, userId: string, cursor: string, download: boolean) {
  const db = locals.DB, businessId = locals.businessId, actor = locals.userId;
  if (!db || !businessId || !actor || !locals.sessionId) return { status: 401 as const };
  if (!userId || userId.length > 128) return { status: 400 as const };
  const authority = await readHrFileAuthority(db, businessId, actor, 'records', userId);
  if (!authority) return { status: 403 as const };
  if (!(await db.prepare('SELECT 1 FROM business_users WHERE business_id = ? AND user_id = ?')
    .bind(businessId, userId).first())) return { status: 404 as const };
  if (!isSensitiveEncryptionConfigured(locals.env)) return { status: 503 as const };

  let state: Cursor, current: string;
  try {
    if (cursor === 'start') {
      const high = await db.prepare('SELECT COALESCE(MAX(rowid), 0) AS n FROM employee_sensitive_record_audit')
        .first<{ n: number }>();
      if (!high || !Number.isSafeInteger(high.n) || high.n < 0) return { status: 503 as const };
      state = { upper: high.n, beforeTime: null, beforeId: null };
      current = await sealCursor(locals.env, businessId, userId, actor, state);
    } else {
      state = await openCursor(locals.env, businessId, userId, actor, cursor);
      current = cursor;
    }
  } catch { return { status: 400 as const }; }

  const values = [businessId, userId, state.upper, state.beforeTime, state.beforeTime,
    state.beforeTime, state.beforeId];
  const result = await db.prepare(activityProof).bind(...values).first<{ proof: string }>();
  if (!result || typeof result.proof !== 'string') return { status: 503 as const };
  const rows = JSON.parse(result.proof) as AuditRow[];
  if (!Array.isArray(rows) || rows.length > PAGE_SIZE + 1) return { status: 503 as const };
  const page = rows.slice(0, PAGE_SIZE);
  let next: string | null = null, archive: Uint8Array | null = null;
  try {
    if (rows.length > PAGE_SIZE) {
      const last = page[page.length - 1];
      next = await sealCursor(locals.env, businessId, userId, actor,
        { upper: state.upper, beforeTime: last[4], beforeId: last[0] });
    }
    if (download) {
      const output: unknown[][] = [['Event ID', 'Action', 'Actor ID', 'Actor name', 'Actor account when recorded', 'Time UTC', 'Details']];
      for (const [id, action, actorId, name, createdAt, details, encrypted] of page) {
        let identity = null;
        if (encrypted) {
          identity = await readI9AuditIdentity(locals.env, businessId, userId, id, encrypted, action, actorId, createdAt, details);
        }
        output.push([id, action, identity?.actorId ?? actorId, identity?.actorName || name,
          identity?.actorEmail ?? '', new Date(createdAt * 1000).toISOString(), details]);
      }
      const csv = '\uFEFF' + output.map(row => row.map(csvEscape).join(',')).join('\r\n') + '\r\n';
      archive = zipSync({ 'activity.csv': strToU8(csv), 'read-me.txt': strToU8(
        'This archive contains one page of recorded I-9 activity for one employee. It does not include forms, supporting documents, all older-workflow history, or activity that was not recorded. Continue to the next page when shown in Crimini. Identity snapshots are available only where recorded. This report does not establish legal compliance.'
      ) }, { level: 0 });
    }
  } catch { return { status: 503 as const }; }
  const eventId = crypto.randomUUID(), now = Math.floor(Date.now() / 1000), metadata = {};
  const action = download ? 'employee_i9_activity_downloaded' : 'employee_i9_activity_viewed';
  const actorEvidence = await prepareI9ActorEvidence(db, locals.env, businessId, userId, actor,
    eventId, action, now, JSON.stringify(metadata));
  const outcome = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId, createdAt: now, action,
    targetUserId: userId, metadata, condition: `(SELECT proof FROM (${activityProof})) IS ?
      AND EXISTS (SELECT 1 FROM business_users WHERE business_id = ? AND user_id = ?) AND (${i9ActorIdentitySql}) IS ?`,
    values: [...values, result.proof, businessId, userId, actor, actorEvidence.proof],
    writes: id => [db.prepare(`INSERT INTO employee_sensitive_record_audit
      (id,business_id,user_id,actor_user_id,action,ip_hash,user_agent_hash,metadata_json,created_at,i9_evidence_json)
      SELECT ?,business_id,target_user_id,actor_user_id,action,ip_hash,user_agent_hash,metadata_json,created_at,?
      FROM account_audit_logs WHERE id = ?`).bind(eventId, actorEvidence.encrypted, id)]
  });
  if (outcome !== 'saved') return { status: outcome === 'changed' ? 409 as const : 503 as const };
  return { status: 200 as const, cursor: current, next, count: page.length, archive };
}
