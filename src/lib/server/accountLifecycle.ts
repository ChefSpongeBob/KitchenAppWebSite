import { error } from '@sveltejs/kit';
import { sha256Hex, verifyPassword } from '#lib/server/auth.ts';
import { checkRateLimit, getRequestIpAddress } from '#lib/server/security.ts';
import { requireStaffStepUp, STAFF_CHANGE_AUTHORITY_SQL, staffChangeBindings } from '#lib/server/platformStaff.ts';
import { sendLifecycleEmail } from '#lib/server/email.ts';
import { logOperationalError } from '#lib/server/observability.ts';

type DB = App.RuntimeEnv['DB'];
const DAY = 86400;
const nowSeconds = () => Math.floor(Date.now() / 1000);
export const lifecycleToken = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
export const lifecycleId = (value: string) => {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(value)) error(400, 'Invalid request.');
  return value;
};
export const liveSessionSql = `EXISTS (SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id
  WHERE s.user_id = ? AND s.id = ? AND s.revoked_at IS NULL AND s.expires_at > MAX(?, unixepoch())
  AND COALESCE(u.is_active, 1) = 1 AND u.deleted_at IS NULL
  AND (s.device_id IS NULL OR EXISTS (SELECT 1 FROM devices d WHERE d.id = s.device_id
    AND d.user_id = s.user_id AND d.revoked_at IS NULL)))`;
const accountProofSql = `SELECT json_array(id, email, email_normalized, password_hash, display_name,
  COALESCE(is_active, 1), updated_at, deleted_at) FROM users WHERE id = ?`;
const receiptGuard = 'EXISTS (SELECT 1 FROM platform_staff_audit WHERE id = ?)';
const selfGuard = 'EXISTS (SELECT 1 FROM account_audit_logs WHERE id = ?)';
// Inactive memberships and retained HR records remain associated with the held restaurant.
const heldRestaurantAssociationSql = `(
  EXISTS (SELECT 1 FROM business_users bu WHERE bu.business_id = h.business_id AND bu.user_id = ?)
  OR EXISTS (SELECT 1 FROM employee_profiles p WHERE p.business_id = h.business_id AND p.user_id = ?)
  OR EXISTS (SELECT 1 FROM employee_onboarding_packages p WHERE p.business_id = h.business_id AND p.user_id = ?)
  OR EXISTS (SELECT 1 FROM employee_sensitive_record_vault v WHERE v.business_id = h.business_id AND v.user_id = ?)
  OR EXISTS (SELECT 1 FROM employee_compliance_documents d WHERE d.business_id = h.business_id AND d.user_id = ?)
)`;
const heldRestaurantUserBindings = (userId: string | null) => [userId, userId, userId, userId, userId];
type Actor = { db: DB; userId: string; sessionId: string; now: number; email: string; proof: string };

export async function lifecycleActor(locals: App.Locals, request?: Request, password?: FormDataEntryValue | null): Promise<Actor> {
  if (!locals.DB || !locals.userId || !locals.sessionId) error(401, 'Sign in to continue.');
  const db = locals.DB, now = nowSeconds();
  const row = await db.prepare(`SELECT u.email, u.password_hash, (${accountProofSql}) AS proof FROM users u
    WHERE u.id = ? AND ${liveSessionSql}`).bind(locals.userId, locals.userId, locals.userId, locals.sessionId, now)
    .first<{ email: string; password_hash: string | null; proof: string }>();
  if (!row) error(403, 'Your access changed. Sign in again.');
  if (request) {
    const limit = await checkRateLimit(db, { action: 'account-lifecycle-reauth',
      identifier: `${locals.userId}:${getRequestIpAddress(request)}`, limit: 10, windowSeconds: 900, blockSeconds: 900 });
    if (!limit.allowed) error(429, 'Please wait before trying again.');
    if (typeof password !== 'string' || !password || password.length > 1024 || !row.password_hash ||
      !(await verifyPassword(password, row.password_hash, locals.env)).valid) error(400, 'Check your current password.');
  }
  return { db, userId: locals.userId, sessionId: locals.sessionId, now, email: row.email, proof: row.proof };
}

export async function lifecycleCommit(db: DB, table: 'account_audit_logs' | 'platform_staff_audit', id: string,
  statements: ReturnType<DB['prepare']>[]) {
  try {
    const result = await db.batch(statements);
    if (result[0].meta.changes !== 1) error(409, 'This request or your access changed. Refresh and try again.');
  } catch (err) {
    if ((err as { status?: number }).status === 409) throw err;
    // A committed receipt distinguishes a lost response from an actual rollback.
    try { if (await db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).bind(id).first()) return; } catch { /* Fail closed. */ }
    logOperationalError({ event: 'account_lifecycle_write_failed', metadata: { phase: 'commit' } });
    error(503, 'The change could not be saved. Try again later.');
  }
}

export type DeletionState = {
  id: string; request_scope: string; email: string; status: string; requester_user_id: string | null;
  requester_business_id: string | null; review_revision: number; verification_token_hash: string | null;
  requested_business_id: string | null;
  verification_expires_at: number | null; verification_sent_at: number | null; verified_user_id: string | null;
  verified_business_id: string | null; verified_account_proof: string | null; identity_verified_at: number | null;
  fulfilled_at: number | null; notice_status: string;
};
export async function deletionState(db: DB, id: string) {
  return db.prepare('SELECT * FROM account_deletion_requests WHERE id = ?').bind(lifecycleId(id)).first<DeletionState>();
}

export async function sendDeletionVerification(locals: App.Locals, id: string, origin: string) {
  const actor = await lifecycleActor(locals), { db, now } = actor;
  const row = await deletionState(db, id);
  if (!row || row.fulfilled_at || row.status === 'closed' || (row.requester_user_id && row.requester_user_id !== actor.userId) ||
    row.email.toLowerCase() !== actor.email.toLowerCase()) error(403, 'This request cannot be verified with this account.');
  if (row.verification_sent_at && row.verification_sent_at > now - 60) error(429, 'Please wait before requesting another email.');
  const limit = await checkRateLimit(db, { action: 'deletion-verification-email', identifier: actor.userId,
    limit: 5, windowSeconds: 3600, blockSeconds: 3600 });
  if (!limit.allowed) error(429, 'Please wait before requesting another verification email.');
  if (row.request_scope === 'workspace' && (!row.requested_business_id || !await db.prepare(`SELECT 1 FROM business_users
    WHERE business_id = ? AND user_id = ? AND role = 'owner' AND COALESCE(is_active, 1) = 1`)
    .bind(row.requested_business_id, actor.userId).first())) error(403, 'Choose the restaurant in a new signed-in request. Only its owner can verify it.');
  const token = lifecycleToken(), hash = await sha256Hex(`deletion:${id}:${token}`), receipt = crypto.randomUUID();
  await lifecycleCommit(db, 'account_audit_logs', receipt, [
    db.prepare(`INSERT INTO account_audit_logs(id, actor_user_id, action, metadata_json, created_at)
      SELECT ?, ?, 'account_deletion_verification_requested', ?, ? WHERE ${liveSessionSql}
      AND (${accountProofSql}) IS ? AND EXISTS (SELECT 1 FROM account_deletion_requests
        WHERE id = ? AND review_revision = ? AND fulfilled_at IS NULL AND status != 'closed')`)
      .bind(receipt, actor.userId, JSON.stringify({ requestId: id }), now, actor.userId, actor.sessionId, now,
        actor.userId, actor.proof, id, row.review_revision),
    db.prepare(`UPDATE account_deletion_requests SET verification_token_hash = ?, verification_expires_at = ?,
      verification_sent_at = ?, verified_user_id = NULL, verified_business_id = NULL, verified_account_proof = NULL,
      identity_verified_at = NULL, review_revision = review_revision + 1, updated_at = ? WHERE id = ? AND ${selfGuard}`)
      .bind(hash, now + DAY, now, now, id, receipt)
  ]);
  const result = await sendLifecycleEmail({ env: locals.env, origin, to: actor.email, kind: 'deletion_verification',
    reference: receipt, path: `/account-deletion?request=${encodeURIComponent(id)}&code=${token}` });
  if (!result.sent) error(503, 'Your request is saved. The verification email could not be sent; try again later.');
}

export async function confirmDeletionRequest(locals: App.Locals, request: Request, input: FormData) {
  const actor = await lifecycleActor(locals, request, input.get('password'));
  const id = lifecycleId(String(input.get('request_id') ?? '')), code = input.get('code');
  if (typeof code !== 'string' || !/^[a-f0-9]{64}$/.test(code)) error(400, 'Open the current verification link.');
  const row = await deletionState(actor.db, id), hash = await sha256Hex(`deletion:${id}:${code}`);
  if (!row || (row.requester_user_id && row.requester_user_id !== actor.userId) || row.email.toLowerCase() !== actor.email.toLowerCase() ||
    row.verification_token_hash !== hash || !row.verification_expires_at || row.verification_expires_at <= actor.now ||
    row.fulfilled_at || row.status === 'closed') error(400, 'This verification link is unavailable or expired.');
  const workspace = row.request_scope === 'workspace' ? row.requested_business_id : null;
  const receipt = crypto.randomUUID(), proof = await sha256Hex(actor.proof), { db, now } = actor;
  await lifecycleCommit(db, 'account_audit_logs', receipt, [
    db.prepare(`INSERT INTO account_audit_logs(id, actor_user_id, action, metadata_json, created_at)
      SELECT ?, ?, 'account_deletion_identity_verified', ?, ? WHERE ${liveSessionSql}
      AND (${accountProofSql}) IS ? AND EXISTS (SELECT 1 FROM account_deletion_requests WHERE id = ?
        AND review_revision = ? AND verification_token_hash = ? AND verification_expires_at > MAX(?, unixepoch())
        AND fulfilled_at IS NULL AND status != 'closed')
      AND (? = 'user' OR EXISTS (SELECT 1 FROM business_users WHERE business_id = ? AND user_id = ?
        AND role = 'owner' AND COALESCE(is_active, 1) = 1))`)
      .bind(receipt, actor.userId, JSON.stringify({ requestId: id }), now, actor.userId, actor.sessionId, now,
        actor.userId, actor.proof, id, row.review_revision, hash, now, row.request_scope, workspace, actor.userId),
    db.prepare(`UPDATE account_deletion_requests SET verified_user_id = ?, verified_business_id = ?,
      verified_account_proof = ?, identity_verified_at = ?, verification_token_hash = NULL,
      verification_expires_at = NULL, status = 'in_review', review_revision = review_revision + 1, updated_at = ?
      WHERE id = ? AND ${selfGuard}`).bind(actor.userId, workspace, proof, now, now, id, receipt)
  ]);
}

export async function deletionPlan(db: DB, row: DeletionState) {
  const blockers: string[] = [], userId = row.verified_user_id, now = nowSeconds();
  if (row.fulfilled_at) return { blockers, canFulfill: false, fulfilled: true, holds: [] };
  if (!userId || !row.identity_verified_at || row.identity_verified_at <= now - DAY) blockers.push('Current account verification is required.');
  const state = userId ? await db.prepare(`SELECT (${accountProofSql}) AS proof,
    (SELECT COUNT(*) FROM business_users bu WHERE bu.user_id = ? AND bu.role = 'owner'
      AND COALESCE(bu.is_active, 1) = 1 AND NOT EXISTS (SELECT 1 FROM account_business_closures c
        WHERE c.business_id = bu.business_id AND c.owner_user_id = bu.user_id AND c.status = 'closed')) AS ownerships,
    (SELECT COUNT(*) FROM platform_staff_members WHERE user_id = ? AND is_active = 1) AS staff,
    (SELECT COUNT(*) FROM users WHERE id = ? AND COALESCE(is_active, 1) = 1 AND deleted_at IS NULL) AS active`)
    .bind(userId, userId, userId, userId).first<{ proof: string; ownerships: number; staff: number; active: number }>() : null;
  if (state && (!state.active || await sha256Hex(state.proof) !== row.verified_account_proof)) blockers.push('The account changed. Verify the request again.');
  if (row.request_scope === 'workspace') blockers.push('Restaurant deletion requires an approved record-retention and disposal policy. No restaurant purge is enabled.');
  if (state?.ownerships && row.request_scope === 'user') blockers.push('Transfer restaurant ownership before deleting this account.');
  if (state?.staff) blockers.push('Remove Crimini Staff access through the separate Staff security process first.');
  if (row.status === 'closed') blockers.push('This review is closed.');
  const holds = (await db.prepare(`SELECT id, scope, reason_code, created_at, revision FROM privacy_record_holds h
    WHERE h.released_at IS NULL AND ((h.scope = 'user' AND h.user_id = ?) OR (h.scope = 'workspace' AND
      (h.business_id = ? OR (? = 'user' AND ${heldRestaurantAssociationSql}))))
    ORDER BY created_at, id LIMIT 51`).bind(userId, row.verified_business_id, row.request_scope,
      ...heldRestaurantUserBindings(userId)).all<{
      id: string; scope: string; reason_code: string; created_at: number; revision: number }>() ).results;
  if (holds.length) blockers.push('An active hold prevents fulfillment.');
  return { blockers, canFulfill: blockers.length === 0 && row.request_scope === 'user', fulfilled: false, holds: holds.slice(0, 50) };
}


export type AccountClosure = {
  id: string; request_id: string; business_id: string; owner_user_id: string; business_name: string;
  status: 'requested' | 'withdrawn' | 'closed'; requested_at: number; updated_at: number;
  records_confirmed_at: number | null; closed_at: number | null; closed_by: string | null;
};

export async function listAccountClosures(db: DB, requestId: string, userId: string, rawAfter: string | null = null) {
  const after = rawAfter ? lifecycleId(rawAfter) : '';
  const result = await db.prepare(`SELECT c.id, c.request_id, c.business_id, c.owner_user_id, c.business_name, c.status,
      c.requested_at, c.updated_at, c.records_confirmed_at, c.closed_at, c.closed_by
    FROM account_business_closures c WHERE c.request_id = ? AND c.owner_user_id = ?
      AND c.status IN ('requested', 'closed') AND c.id > ? ORDER BY c.id LIMIT 51`)
    .bind(lifecycleId(requestId), userId, after).all<AccountClosure>();
  const items = result.results.slice(0, 50);
  return { items, after: after || null, next: result.results.length > 50 ? items[49].id : null };
}

export async function listOwnedClosureBusinesses(db: DB, requestId: string, userId: string, rawAfter: string | null = null) {
  const after = rawAfter ? lifecycleId(rawAfter) : '';
  const result = await db.prepare(`SELECT b.id, b.name, c.id AS closure_id, c.status AS closure_status,
      EXISTS (SELECT 1 FROM business_users other JOIN users u ON u.id = other.user_id
        WHERE other.business_id = b.id AND other.user_id != bu.user_id AND other.role = 'owner'
          AND COALESCE(other.is_active, 1) = 1 AND COALESCE(u.is_active, 1) = 1 AND u.deleted_at IS NULL) AS other_owner
    FROM business_users bu JOIN businesses b ON b.id = bu.business_id
    LEFT JOIN account_business_closures c ON c.business_id = b.id AND c.owner_user_id = bu.user_id
      AND c.request_id = ? AND c.status IN ('requested', 'closed')
    WHERE bu.user_id = ? AND bu.role = 'owner' AND COALESCE(bu.is_active, 1) = 1 AND b.id > ?
    ORDER BY b.id LIMIT 51`).bind(lifecycleId(requestId), userId, after).all<{
      id: string; name: string; closure_id: string | null; closure_status: 'requested' | 'closed' | null; other_owner: number }>();
  const items = result.results.slice(0, 50);
  return { items, after: after || null, next: result.results.length > 50 ? items[49].id : null };
}

export async function requestAccountBusinessClosure(locals: App.Locals, request: Request, input: FormData) {
  const actor = await lifecycleActor(locals, request, input.get('password'));
  const id = lifecycleId(String(input.get('request_id') ?? ''));
  const businessId = lifecycleId(String(input.get('business_id') ?? ''));
  const name = input.get('business_name');
  if (typeof name !== 'string' || !name || name.length > 240 || input.get('confirm') !== 'CLOSE' || input.get('understand') !== 'yes')
    error(400, 'Confirm the restaurant and acknowledge the closure details.');
  const row = await deletionState(actor.db, id), proof = await sha256Hex(actor.proof);
  if (!row || row.request_scope !== 'user' || row.verified_user_id !== actor.userId || !row.identity_verified_at ||
      row.identity_verified_at <= actor.now - DAY || row.verified_account_proof !== proof || row.fulfilled_at || row.status === 'closed')
    error(409, 'Verify this account deletion request again.');
  const closureId = crypto.randomUUID(), audit = crypto.randomUUID(), { db, now } = actor;
  await lifecycleCommit(db, 'account_audit_logs', audit, [
    db.prepare(`INSERT INTO account_audit_logs(id, business_id, actor_user_id, action, metadata_json, created_at)
      SELECT ?, ?, ?, 'account_business_closure_requested', ?, ? WHERE ${liveSessionSql}
      AND (${accountProofSql}) IS ? AND EXISTS (SELECT 1 FROM account_deletion_requests r
        WHERE r.id = ? AND r.request_scope = 'user' AND r.verified_user_id = ? AND r.verified_account_proof = ?
          AND r.review_revision = ? AND r.identity_verified_at > MAX(?, unixepoch() - ?)
          AND r.fulfilled_at IS NULL AND r.status != 'closed')
      AND EXISTS (SELECT 1 FROM business_users bu JOIN businesses b ON b.id = bu.business_id
        WHERE bu.business_id = ? AND bu.user_id = ? AND bu.role = 'owner'
          AND COALESCE(bu.is_active, 1) = 1 AND b.name = ?)
      AND NOT EXISTS (SELECT 1 FROM business_users other JOIN users u ON u.id = other.user_id
        WHERE other.business_id = ? AND other.user_id != ? AND other.role = 'owner'
          AND COALESCE(other.is_active, 1) = 1 AND COALESCE(u.is_active, 1) = 1 AND u.deleted_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM account_business_closures c WHERE c.business_id = ? AND c.status IN ('requested', 'closed'))`)
      .bind(audit, businessId, actor.userId, JSON.stringify({ requestId: id, closureId }), now,
        actor.userId, actor.sessionId, now, actor.userId, actor.proof,
        id, actor.userId, proof, row.review_revision, now - DAY, DAY, businessId, actor.userId, name,
        businessId, actor.userId, businessId),
    db.prepare(`INSERT INTO account_business_closures(id, request_id, business_id, owner_user_id, business_name,
        status, requested_at, updated_at) SELECT ?, ?, ?, ?, ?, 'requested', ?, ? WHERE ${selfGuard}`)
      .bind(closureId, id, businessId, actor.userId, name, now, now, audit),
    db.prepare(`UPDATE account_deletion_requests SET review_revision = review_revision + 1, updated_at = ?
      WHERE id = ? AND ${selfGuard}`).bind(now, id, audit)
  ]);
}

export async function withdrawAccountBusinessClosure(locals: App.Locals, input: FormData) {
  const actor = await lifecycleActor(locals), id = lifecycleId(String(input.get('request_id') ?? ''));
  const closureId = lifecycleId(String(input.get('closure_id') ?? ''));
  const audit = crypto.randomUUID(), { db, now } = actor;
  await lifecycleCommit(db, 'account_audit_logs', audit, [
    db.prepare(`INSERT INTO account_audit_logs(id, business_id, actor_user_id, action, metadata_json, created_at)
      SELECT ?, c.business_id, ?, 'account_business_closure_withdrawn', ?, ? FROM account_business_closures c
      WHERE c.id = ? AND c.request_id = ? AND c.owner_user_id = ? AND c.status = 'requested'
        AND ${liveSessionSql} AND (${accountProofSql}) IS ?`)
      .bind(audit, actor.userId, JSON.stringify({ requestId: id, closureId }), now, closureId, id, actor.userId,
        actor.userId, actor.sessionId, now, actor.userId, actor.proof),
    db.prepare(`UPDATE account_business_closures SET status = 'withdrawn', updated_at = ?
      WHERE id = ? AND request_id = ? AND ${selfGuard}`).bind(now, closureId, id, audit),
    db.prepare(`UPDATE account_deletion_requests SET review_revision = review_revision + 1, updated_at = ?
      WHERE id = ? AND fulfilled_at IS NULL AND ${selfGuard}`).bind(now, id, audit)
  ]);
}


async function staffContext(locals: App.Locals) {
  const staff = await requireStaffStepUp(locals, ['owner']);
  if (!locals.sessionId) error(403, 'Staff verification required.');
  const now = nowSeconds();
  return { db: locals.DB, staff, now, values: staffChangeBindings(staff, locals.sessionId, now, ['owner', 'owner']) };
}

export async function closeAccountBusiness(locals: App.Locals, id: string, input: FormData) {
  const { db, staff, now, values } = await staffContext(locals);
  if (input.get('confirm') !== 'CLOSE' || input.get('records_ready') !== 'yes')
    error(400, 'Confirm the record handoff and type CLOSE.');
  const requestId = lifecycleId(id), closureId = lifecycleId(String(input.get('closure_id') ?? ''));
  const revision = Number(input.get('review_revision')), row = await deletionState(db, requestId);
  const closure = await db.prepare(`SELECT * FROM account_business_closures
    WHERE id = ? AND request_id = ?`).bind(closureId, requestId).first<AccountClosure>();
  if (!row || !closure || row.request_scope !== 'user' || row.verified_user_id !== closure.owner_user_id)
    error(409, 'Refresh the verified request.');
  if (closure.status === 'closed') return;
  if (closure.status !== 'requested' || !Number.isSafeInteger(revision) || revision !== row.review_revision ||
      !row.identity_verified_at || row.identity_verified_at <= now - DAY || row.fulfilled_at || row.status === 'closed')
    error(409, 'Refresh the request and verify the account again.');
  const owner = await db.prepare(`SELECT (${accountProofSql}) AS proof FROM users WHERE id = ?`)
    .bind(closure.owner_user_id, closure.owner_user_id).first<{ proof: string }>();
  if (!owner || await sha256Hex(owner.proof) !== row.verified_account_proof)
    error(409, 'The owner account changed. Verify the request again.');
  const audit = crypto.randomUUID(), ownerId = closure.owner_user_id;
  await lifecycleCommit(db, 'platform_staff_audit', audit, [
    db.prepare(`INSERT INTO platform_staff_audit(id, actor_user_id, action, business_id, reason, created_at)
      SELECT ?, ?, 'account_business_closure_completed', c.business_id, ?, ?
      FROM account_business_closures c
      JOIN account_deletion_requests r ON r.id = c.request_id
      JOIN business_users bu ON bu.business_id = c.business_id AND bu.user_id = c.owner_user_id
      JOIN businesses b ON b.id = c.business_id
      JOIN users u ON u.id = c.owner_user_id
      WHERE c.id = ? AND c.request_id = ? AND c.owner_user_id = ? AND c.status = 'requested'
        AND r.request_scope = 'user' AND r.verified_user_id = c.owner_user_id AND r.verified_account_proof = ?
        AND r.review_revision = ? AND r.identity_verified_at > MAX(?, unixepoch() - ?)
        AND r.fulfilled_at IS NULL AND r.status != 'closed'
        AND (${accountProofSql}) IS ?
        AND bu.role = 'owner' AND COALESCE(bu.is_active, 1) = 1 AND COALESCE(u.is_active, 1) = 1
        AND u.deleted_at IS NULL AND b.name = c.business_name
        AND NOT EXISTS (SELECT 1 FROM business_users other JOIN users ou ON ou.id = other.user_id
          WHERE other.business_id = c.business_id AND other.user_id != c.owner_user_id AND other.role = 'owner'
            AND COALESCE(other.is_active, 1) = 1 AND COALESCE(ou.is_active, 1) = 1 AND ou.deleted_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM privacy_record_holds h WHERE h.released_at IS NULL AND
          ((h.scope = 'user' AND h.user_id = c.owner_user_id) OR (h.scope = 'workspace' AND h.business_id = c.business_id)))
        AND ${STAFF_CHANGE_AUTHORITY_SQL}`)
      .bind(audit, staff.userId, `Request ${requestId}; closure ${closureId}`, now,
        closureId, requestId, ownerId, row.verified_account_proof, revision, now - DAY, DAY, ownerId, owner.proof, ...values),
    db.prepare(`UPDATE business_trials SET status = 'canceled', canceled_at = COALESCE(canceled_at, ?),
      cancellation_reason = 'account_closure', updated_at = ? WHERE business_id = ? AND ${receiptGuard}`)
      .bind(now, now, closure.business_id, audit),
    db.prepare(`UPDATE businesses SET status = 'canceled', updated_at = ? WHERE id = ? AND ${receiptGuard}`)
      .bind(now, closure.business_id, audit),
    db.prepare(`UPDATE account_business_closures SET status = 'closed', records_confirmed_at = ?, closed_at = ?,
      closed_by = ?, updated_at = ? WHERE id = ? AND request_id = ? AND ${receiptGuard}`)
      .bind(now, now, staff.userId, now, closureId, requestId, audit),
    db.prepare(`UPDATE account_deletion_requests SET review_revision = review_revision + 1, updated_at = ?
      WHERE id = ? AND ${receiptGuard}`).bind(now, requestId, audit)
  ]);
}

export async function changeDeletionHold(locals: App.Locals, id: string, input: FormData) {
  const { db, staff, now, values } = await staffContext(locals), row = await deletionState(db, id);
  const revision = Number(input.get('review_revision'));
  if (!row || row.fulfilled_at || !row.verified_user_id || !row.identity_verified_at || row.review_revision !== revision)
    error(409, 'Verify the request and refresh before changing a hold.');
  const releaseId = input.get('hold_id'), holdRevision = Number(input.get('hold_revision'));
  const scope = row.request_scope, target = scope === 'workspace' ? row.verified_business_id : row.verified_user_id;
  if (!target) error(409, 'Verify the request first.');
  const reason = String(input.get('reason_code') ?? '');
  if (!releaseId && !['legal', 'dispute', 'retention_review'].includes(reason)) error(400, 'Choose a hold reason.');
  if (releaseId && (typeof releaseId !== 'string' || !Number.isSafeInteger(holdRevision) || holdRevision < 1)) error(400, 'Refresh the hold.');
  const audit = crypto.randomUUID();
  const condition = releaseId ? `AND EXISTS (SELECT 1 FROM privacy_record_holds WHERE id = ? AND revision = ?
    AND scope = ? AND ${scope === 'workspace' ? 'business_id' : 'user_id'} = ? AND released_at IS NULL)` : '';
  await lifecycleCommit(db, 'platform_staff_audit', audit, [
    db.prepare(`INSERT INTO platform_staff_audit(id, actor_user_id, action, business_id, reason, created_at)
      SELECT ?, ?, ?, ?, ?, ? WHERE ${STAFF_CHANGE_AUTHORITY_SQL} AND EXISTS
      (SELECT 1 FROM account_deletion_requests WHERE id = ? AND review_revision = ? AND fulfilled_at IS NULL) ${condition}`)
      .bind(audit, staff.userId, releaseId ? 'privacy_hold_released' : 'privacy_hold_created', row.verified_business_id,
        `Request ${id}`, now, ...values, id, revision, ...(releaseId ? [releaseId, holdRevision, scope, target] : [])),
    releaseId ? db.prepare(`UPDATE privacy_record_holds SET released_at = ?, released_by = ?, revision = revision + 1
      WHERE id = ? AND ${receiptGuard}`).bind(now, staff.userId, releaseId, audit)
      : db.prepare(`INSERT INTO privacy_record_holds(id, scope, user_id, business_id, reason_code, created_at, created_by)
        SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${receiptGuard}`)
        .bind(crypto.randomUUID(), scope, scope === 'user' ? target : null, scope === 'workspace' ? target : null, reason, now, staff.userId, audit),
    db.prepare(`UPDATE account_deletion_requests SET review_revision = review_revision + 1, updated_at = ?
      WHERE id = ? AND ${receiptGuard}`).bind(now, id, audit)
  ]);
}

export async function fulfillAccountDeletion(locals: App.Locals, id: string, input: FormData, origin: string) {
  const { db, staff, now, values } = await staffContext(locals), row = await deletionState(db, id);
  if (!row || input.get('confirm') !== 'DELETE') error(400, 'Type DELETE to confirm.');
  if (row.fulfilled_at) return;
  const revision = Number(input.get('review_revision')), plan = await deletionPlan(db, row);
  if (!plan.canFulfill) error(409, plan.blockers[0] || 'This request cannot be fulfilled.');
  if (!Number.isSafeInteger(revision) || revision !== row.review_revision) error(409, 'Refresh the request before deleting.');
  const userId = row.verified_user_id!, account = await db.prepare(`SELECT email, (${accountProofSql}) AS proof FROM users WHERE id = ?`)
    .bind(userId, userId).first<{ email: string; proof: string }>();
  if (!account) error(409, 'Verify the request again.');
  const audit = crypto.randomUUID(), retiredIdentity = `deleted:${crypto.randomUUID()}`;
  await lifecycleCommit(db, 'platform_staff_audit', audit, [
    db.prepare(`INSERT INTO platform_staff_audit(id, actor_user_id, action, reason, created_at)
      SELECT ?, ?, 'account_deletion_fulfilled', ?, ? WHERE ${STAFF_CHANGE_AUTHORITY_SQL}
      AND EXISTS (SELECT 1 FROM account_deletion_requests WHERE id = ? AND review_revision = ?
        AND verified_user_id = ? AND verified_account_proof = ? AND identity_verified_at > MAX(?, unixepoch() - ?)
        AND request_scope = 'user' AND status != 'closed' AND fulfilled_at IS NULL)
      AND (${accountProofSql}) IS ? AND NOT EXISTS (SELECT 1 FROM business_users bu
         WHERE bu.user_id = ? AND bu.role = 'owner' AND COALESCE(bu.is_active, 1) = 1
         AND NOT EXISTS (SELECT 1 FROM account_business_closures c WHERE c.business_id = bu.business_id
           AND c.owner_user_id = bu.user_id AND c.status = 'closed'))
      AND NOT EXISTS (SELECT 1 FROM platform_staff_members WHERE user_id = ? AND is_active = 1)
      AND NOT EXISTS (SELECT 1 FROM privacy_record_holds WHERE user_id = ? AND released_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM privacy_record_holds h WHERE h.scope = 'workspace'
        AND h.released_at IS NULL AND ${heldRestaurantAssociationSql})`)
      .bind(audit, staff.userId, `Request ${id}`, now, ...values, id, revision, userId, await sha256Hex(account.proof),
        now - DAY, DAY, userId, account.proof, userId, userId, userId, ...heldRestaurantUserBindings(userId)),
    db.prepare(`UPDATE users SET email = ?, email_normalized = ?, password_hash = NULL, display_name = '',
      is_active = 0, email_verified_at = NULL, deleted_at = ?, updated_at = ? WHERE id = ? AND ${receiptGuard}`)
      .bind('', retiredIdentity, now, now, userId, audit),
    db.prepare(`UPDATE business_users SET is_active = 0, updated_at = ? WHERE user_id = ? AND ${receiptGuard}`).bind(now, userId, audit),
    db.prepare(`UPDATE account_business_closures SET status = 'withdrawn', updated_at = ?
      WHERE owner_user_id = ? AND status = 'requested' AND ${receiptGuard}`).bind(now, userId, audit),
    ...['password_resets', 'sessions', 'devices', 'user_preferences', 'push_notification_devices'].map(table =>
      db.prepare(`DELETE FROM ${table} WHERE user_id = ? AND ${receiptGuard}`).bind(userId, audit)),
    db.prepare(`DELETE FROM user_invites WHERE email_normalized = ? AND ${receiptGuard}`).bind(account.email.toLowerCase(), audit),
    db.prepare(`UPDATE business_invites SET revoked_at = ? WHERE email_normalized = ? AND used_at IS NULL
      AND revoked_at IS NULL AND ${receiptGuard}`).bind(now, account.email.toLowerCase(), audit),
    db.prepare(`UPDATE account_deletion_requests SET fulfilled_at = ?, fulfilled_by = ?, fulfillment_receipt = ?,
      status = 'fulfilled', verification_token_hash = NULL, verification_expires_at = NULL,
      review_revision = review_revision + 1, updated_at = ? WHERE id = ? AND ${receiptGuard}`)
      .bind(now, staff.userId, audit, now, id, audit)
  ]);
  try { await sendDeletionCompletion(locals, id, origin); }
  catch { logOperationalError({ event: 'account_deletion_completion_notice_failed', metadata: { phase: 'notification' } }); }
}

export async function sendDeletionCompletion(locals: App.Locals, id: string, origin: string) {
  const { db, staff, now, values } = await staffContext(locals), row = await deletionState(db, id);
  if (!row?.fulfilled_at || row.notice_status === 'accepted') return;
  const result = await sendLifecycleEmail({ env: locals.env, origin, to: row.email, kind: 'deletion_complete', reference: id });
  const audit = crypto.randomUUID();
  await lifecycleCommit(db, 'platform_staff_audit', audit, [
    db.prepare(`INSERT INTO platform_staff_audit(id, actor_user_id, action, reason, created_at)
      SELECT ?, ?, 'account_deletion_notice_attempted', ?, ? WHERE ${STAFF_CHANGE_AUTHORITY_SQL}`)
      .bind(audit, staff.userId, `Request ${id}`, now, ...values),
    db.prepare(`UPDATE account_deletion_requests SET notice_status = ? WHERE id = ? AND fulfilled_at IS NOT NULL
      AND notice_status != 'accepted' AND ${receiptGuard}`).bind(result.sent ? 'accepted' : 'failed', id, audit)
  ]);
}
