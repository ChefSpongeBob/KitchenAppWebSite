import { error } from '@sveltejs/kit';
import { sha256Hex } from '#lib/server/auth.ts';
import { lifecycleActor, lifecycleCommit, lifecycleId, lifecycleToken, liveSessionSql } from '#lib/server/accountLifecycle.ts';
import { sendLifecycleEmail } from '#lib/server/email.ts';
import { logOperationalError } from '#lib/server/observability.ts';

type DB = App.RuntimeEnv['DB'];
type Transfer = { id: string; business_id: string; from_user_id: string; to_user_id: string; status: string;
  token_hash: string | null; authority_proof: string; created_at: number; expires_at: number; revision: number;
  business_name: string; from_email: string; to_email: string };
// Both memberships and credentials participate in the commit-time proof. No password hash is stored in the transfer.
const proofSql = `SELECT json_array(b.id, b.status, b.updated_at,
  f.role, f.permission_template, f.position_id, f.is_active, f.updated_at,
  t.role, t.permission_template, t.position_id, t.is_active, t.updated_at,
  fu.email, fu.password_hash, fu.is_active, fu.updated_at, fu.deleted_at,
  tu.email, tu.password_hash, tu.is_active, tu.updated_at, tu.deleted_at)
  FROM businesses b JOIN business_users f ON f.business_id = b.id AND f.user_id = ?
  JOIN business_users t ON t.business_id = b.id AND t.user_id = ?
  JOIN users fu ON fu.id = f.user_id JOIN users tu ON tu.id = t.user_id
  WHERE b.id = ? AND f.role = 'owner' AND COALESCE(f.is_active, 1) = 1 AND COALESCE(t.is_active, 1) = 1
    AND COALESCE(fu.is_active, 1) = 1 AND COALESCE(tu.is_active, 1) = 1
    AND fu.deleted_at IS NULL AND tu.deleted_at IS NULL`;
const guard = 'EXISTS (SELECT 1 FROM account_audit_logs WHERE id = ?)';

async function readProof(db: DB, from: string, to: string, business: string) {
  const row = await db.prepare(`SELECT (${proofSql}) AS proof`).bind(from, to, business).first<{ proof: string | null }>();
  return row?.proof ?? null;
}

export async function loadOwnershipWorkspace(locals: App.Locals, businessId: string) {
  const actor = await lifecycleActor(locals), id = lifecycleId(businessId);
  const business = await actor.db.prepare(`SELECT b.id, b.name FROM businesses b JOIN business_users bu ON bu.business_id = b.id
    WHERE b.id = ? AND bu.user_id = ? AND bu.role = 'owner' AND COALESCE(bu.is_active, 1) = 1`)
    .bind(id, actor.userId).first<{ id: string; name: string }>();
  if (!business) error(403, 'Restaurant owner access required.');
  const pending = await actor.db.prepare(`SELECT id, status, expires_at, revision, sent_at FROM business_ownership_transfers
    WHERE business_id = ? AND from_user_id = ? AND status = 'pending' LIMIT 1`)
    .bind(id, actor.userId).first<{ id: string; status: string; expires_at: number; revision: number; sent_at: number | null }>();
  return { business, pending };
}

export async function beginOwnershipTransfer(locals: App.Locals, request: Request, input: FormData, origin: string) {
  const actor = await lifecycleActor(locals, request, input.get('password')), businessId = lifecycleId(String(input.get('business_id') ?? ''));
  const email = input.get('email'), { db, userId, sessionId, now } = actor;
  if (typeof email !== 'string' || email.length > 180 || !email.trim()) error(400, "Enter the new owner's account email.");
  const target = await db.prepare(`SELECT u.id, u.email FROM users u JOIN business_users bu ON bu.user_id = u.id
    WHERE bu.business_id = ? AND u.email_normalized = ? AND COALESCE(bu.is_active, 1) = 1
      AND COALESCE(u.is_active, 1) = 1 AND u.deleted_at IS NULL`).bind(businessId, email.trim().toLowerCase()).first<{ id: string; email: string }>();
  if (!target || target.id === userId) error(400, 'Choose another active member of this restaurant.');
  const before = await readProof(db, userId, target.id, businessId);
  if (!before) error(403, 'Restaurant owner access required.');
  const transferId = crypto.randomUUID(), receipt = crypto.randomUUID(), token = lifecycleToken();
  await lifecycleCommit(db, 'account_audit_logs', receipt, [
    db.prepare(`INSERT INTO account_audit_logs(id, business_id, actor_user_id, target_user_id, action, metadata_json, created_at)
      SELECT ?, ?, ?, ?, 'ownership_transfer_requested', ?, ? WHERE ${liveSessionSql}
      AND (${proofSql}) IS ? AND NOT EXISTS (SELECT 1 FROM business_ownership_transfers
        WHERE business_id = ? AND from_user_id = ? AND status = 'pending' AND expires_at > MAX(?, unixepoch()))`)
      .bind(receipt, businessId, userId, target.id, JSON.stringify({ transferId }), now, userId, sessionId, now,
        userId, target.id, businessId, before, businessId, userId, now),
    db.prepare(`UPDATE business_ownership_transfers SET status = 'expired', token_hash = NULL, revision = revision + 1
      WHERE business_id = ? AND from_user_id = ? AND status = 'pending' AND ${guard}`).bind(businessId, userId, receipt),
    db.prepare(`INSERT INTO business_ownership_transfers(id, business_id, from_user_id, to_user_id, token_hash,
      authority_proof, created_at, expires_at) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard}`)
      .bind(transferId, businessId, userId, target.id, await sha256Hex(`ownership:${transferId}:${token}`), await sha256Hex(before), now, now + 86400, receipt)
  ]);
  const result = await sendLifecycleEmail({ env: locals.env, origin, to: target.email, kind: 'ownership_invitation',
    reference: transferId, path: `/ownership-transfer?transfer=${transferId}&code=${token}` });
  if (!result.sent) error(503, 'The transfer is saved but the email could not be sent. Cancel it before trying again.');
  try { await db.prepare(`UPDATE business_ownership_transfers SET sent_at = ? WHERE id = ? AND status = 'pending'`).bind(now, transferId).run(); }
  catch { logOperationalError({ event: 'ownership_transfer_notice_receipt_failed', metadata: { phase: 'notification' } }); }
}

export async function loadOwnershipTransfer(locals: App.Locals, id: string, code: string | null) {
  const actor = await lifecycleActor(locals);
  if (!code || !/^[a-f0-9]{64}$/.test(code)) error(400, 'Open the current transfer link.');
  const row = await actor.db.prepare(`SELECT t.*, b.name AS business_name, fu.email AS from_email, tu.email AS to_email
    FROM business_ownership_transfers t JOIN businesses b ON b.id = t.business_id
    JOIN users fu ON fu.id = t.from_user_id JOIN users tu ON tu.id = t.to_user_id
    WHERE t.id = ? AND t.to_user_id = ? AND t.token_hash = ? AND t.status = 'pending' AND t.expires_at > ?`)
    .bind(lifecycleId(id), actor.userId, await sha256Hex(`ownership:${id}:${code}`), actor.now).first<Transfer>();
  if (!row) error(400, 'This transfer link is unavailable or expired.');
  const before = await readProof(actor.db, row.from_user_id, row.to_user_id, row.business_id);
  if (!before || await sha256Hex(before) !== row.authority_proof) error(409, 'The restaurant or account changed. Ask the owner for a new transfer.');
  return { row, before };
}

export async function acceptOwnershipTransfer(locals: App.Locals, request: Request, input: FormData, origin: string) {
  const actor = await lifecycleActor(locals, request, input.get('password')), id = lifecycleId(String(input.get('transfer_id') ?? ''));
  if (input.get('confirm') !== 'ACCEPT') error(400, 'Type ACCEPT to confirm.');
  const { row, before } = await loadOwnershipTransfer(locals, id, String(input.get('code') ?? ''));
  const receipt = crypto.randomUUID(), { db, now } = actor;
  await lifecycleCommit(db, 'account_audit_logs', receipt, [
    db.prepare(`INSERT INTO account_audit_logs(id, business_id, actor_user_id, target_user_id, action, metadata_json, created_at)
      SELECT ?, ?, ?, ?, 'ownership_transfer_accepted', ?, ? WHERE ${liveSessionSql} AND (${proofSql}) IS ?
      AND EXISTS (SELECT 1 FROM business_ownership_transfers WHERE id = ? AND revision = ? AND status = 'pending'
        AND token_hash = ? AND expires_at > MAX(?, unixepoch()))`)
      .bind(receipt, row.business_id, actor.userId, row.from_user_id, JSON.stringify({ transferId: id }), now,
        actor.userId, actor.sessionId, now, row.from_user_id, row.to_user_id, row.business_id, before,
        id, row.revision, row.token_hash, now),
    db.prepare(`UPDATE business_users SET role = 'owner', permission_template = 'owner', position_id = NULL, updated_at = ?
      WHERE business_id = ? AND user_id = ? AND ${guard}`).bind(now, row.business_id, row.to_user_id, receipt),
    db.prepare(`UPDATE business_users SET role = 'manager', permission_template = 'general_manager', position_id = NULL, updated_at = ?
      WHERE business_id = ? AND user_id = ? AND ${guard}`).bind(now, row.business_id, row.from_user_id, receipt),
    db.prepare(`INSERT INTO account_audit_logs(id, business_id, actor_user_id, target_user_id, action, metadata_json, created_at)
      SELECT ?, c.business_id, ?, c.owner_user_id, 'account_business_closure_withdrawn',
        json_object('requestId', c.request_id, 'closureId', c.id, 'reason', 'ownership_transfer'), ?
      FROM account_business_closures c WHERE c.business_id = ? AND c.owner_user_id = ?
        AND c.status = 'requested' AND ${guard}`)
      .bind(crypto.randomUUID(), actor.userId, now, row.business_id, row.from_user_id, receipt),
    db.prepare(`UPDATE account_business_closures SET status = 'withdrawn', updated_at = ?
      WHERE business_id = ? AND owner_user_id = ? AND status = 'requested' AND ${guard}`)
      .bind(now, row.business_id, row.from_user_id, receipt),
    db.prepare(`UPDATE business_ownership_transfers SET status = 'accepted', token_hash = NULL,
      accepted_at = ?, revision = revision + 1 WHERE id = ? AND ${guard}`).bind(now, id, receipt),
    // Other outstanding offers from this former owner cannot subsequently restore or transfer ownership.
    db.prepare(`UPDATE business_ownership_transfers SET status = 'canceled', token_hash = NULL, revision = revision + 1
      WHERE business_id = ? AND from_user_id = ? AND status = 'pending' AND ${guard}`).bind(row.business_id, row.from_user_id, receipt)
  ]);
  // Store purchase/customer identities are historical billing evidence, not transferable restaurant roles.
  try {
    const notice = await sendLifecycleEmail({ env: locals.env, origin, to: [row.from_email, row.to_email],
      kind: 'ownership_complete', reference: id });
    if (!notice.sent) logOperationalError({ event: 'ownership_transfer_notice_failed', metadata: { phase: 'notification' } });
  } catch { logOperationalError({ event: 'ownership_transfer_notice_failed', metadata: { phase: 'notification' } }); }
}

export async function cancelOwnershipTransfer(locals: App.Locals, input: FormData) {
  const actor = await lifecycleActor(locals), id = lifecycleId(String(input.get('transfer_id') ?? ''));
  const revision = Number(input.get('revision')), receipt = crypto.randomUUID(), { db, now } = actor;
  if (!Number.isSafeInteger(revision) || revision < 1) error(400, 'Refresh the transfer.');
  await lifecycleCommit(db, 'account_audit_logs', receipt, [
    db.prepare(`INSERT INTO account_audit_logs(id, business_id, actor_user_id, action, metadata_json, created_at)
      SELECT ?, business_id, ?, 'ownership_transfer_canceled', ?, ? FROM business_ownership_transfers
      WHERE id = ? AND from_user_id = ? AND revision = ? AND status = 'pending' AND ${liveSessionSql}`)
      .bind(receipt, actor.userId, JSON.stringify({ transferId: id }), now, id, actor.userId, revision,
        actor.userId, actor.sessionId, now),
    db.prepare(`UPDATE business_ownership_transfers SET status = 'canceled', token_hash = NULL, revision = revision + 1
      WHERE id = ? AND ${guard}`).bind(id, receipt)
  ]);
}
