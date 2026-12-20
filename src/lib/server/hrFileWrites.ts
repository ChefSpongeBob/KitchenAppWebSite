import { ALL_BUSINESS_CAPABILITIES, resolveBusinessCapabilities,
  type BusinessCapability, type BusinessCapabilityOverrides } from '#lib/server/permissions.ts';
import { hashedAuditValue, getRequestIpAddress } from '#lib/server/security.ts';
import { logOperationalError } from '#lib/server/observability.ts';
import { i9ActorIdentitySql, prepareI9ActorEvidence } from '#lib/server/i9AuditEvidence.ts';

type D1 = App.RuntimeEnv['DB'];

// This exact authority snapshot is compared again inside the file-write transaction.
const authoritySql = `SELECT json_object(
  'role', bu.role, 'template', COALESCE(bp.base_template, bu.permission_template, bu.role, 'staff'),
  'position', bu.position_id, 'status', b.status,
  'individual', (SELECT json_group_array(json_array(permission_key, is_enabled)) FROM
    (SELECT permission_key, is_enabled FROM employee_role_permissions
     WHERE business_id = bu.business_id AND user_id = bu.user_id ORDER BY permission_key)),
  'positionOverrides', (SELECT json_group_array(json_array(permission_key, is_enabled)) FROM
    (SELECT permission_key, is_enabled FROM business_position_permissions
     WHERE business_id = bu.business_id AND position_id = bp.id ORDER BY permission_key))
) AS proof FROM business_users bu
JOIN users u ON u.id = bu.user_id AND u.is_active = 1
JOIN businesses b ON b.id = bu.business_id
LEFT JOIN business_positions bp ON bp.id = bu.position_id AND bp.business_id = bu.business_id
WHERE bu.business_id = ? AND bu.user_id = ? AND COALESCE(bu.is_active, 1) = 1
  AND COALESCE(b.status, 'active') IN ('active', 'trialing', 'past_due', 'pending_payment')`;

export async function readHrFileAuthority(db: D1, businessId: string, actor: string | null | undefined,
  purpose: 'template' | 'i9' | 'self' | 'send' | 'people' | 'records' | 'records_edit' | 'media' | 'media_template' | 'schedule' | 'permissions', targetUserId?: string) {
  if (!actor) return null;
  const row = await db.prepare(authoritySql).bind(businessId, actor).first<{ proof: string }>();
  if (!row) return null;
  const state = JSON.parse(row.proof) as { role: string; template: string;
    individual: [string, number][]; positionOverrides: [string, number][] };
  const overrides = (rows: [string, number][]) => Object.fromEntries(rows
    .filter(([key]) => (ALL_BUSINESS_CAPABILITIES as readonly string[]).includes(key))
    .map(([key, value]) => [key, value === 1])) as BusinessCapabilityOverrides;
  const individual = overrides(state.individual);
  const capabilities = resolveBusinessCapabilities(state.role, state.template, individual, overrides(state.positionOverrides));
  const has = (capability: BusinessCapability) => capabilities.includes(capability);
  const staffSensitive = has('view_sensitive_employee_data') ||
    (individual.view_sensitive_employee_data !== false && state.individual.some(([key, value]) => key === 'hr_sensitive_access' && value === 1));
  const sensitive = actor === targetUserId || staffSensitive;
  const permitted = purpose === 'permissions' ? has('manage_permissions') : purpose === 'schedule' ? has('manage_schedule') : purpose === 'media' ? sensitive : purpose === 'media_template' ? has('view_sensitive_employee_data')
    : purpose === 'records_edit' ? has('manage_people') && staffSensitive
    : purpose === 'records' ? has('view_people') && sensitive
    : purpose === 'people' ? has('admin_access') && has('manage_people')
    : purpose === 'self' ? actor === targetUserId : purpose === 'send'
    ? has('admin_access') && has('manage_onboarding') : purpose === 'template'
      ? has('admin_access') && has('manage_hr_setup') : has('review_onboarding') && sensitive;
  return permitted
    ? { businessId, actor, proof: row.proof, role: state.role, template: state.template, capabilities } : null;
}

export function businessAuthoritySnapshotGuard(authority: NonNullable<Awaited<ReturnType<typeof readHrFileAuthority>>>) {
  return { sql: `(${authoritySql}) IS ?`, values: [authority.businessId, authority.actor, authority.proof] };
}

export const liveHrSessionSql = `EXISTS (SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id
  WHERE s.id = ? AND s.user_id = ? AND s.revoked_at IS NULL AND s.expires_at > unixepoch()
    AND u.is_active = 1 AND u.deleted_at IS NULL
    AND (s.device_id IS NULL OR EXISTS (SELECT 1 FROM devices d WHERE d.id = s.device_id
      AND d.user_id = s.user_id AND d.revoked_at IS NULL)))`;

// The audit receipt and all authorization/reference checks share one D1 statement.
export async function confirmHrMediaRead(db: D1, request: Request,
  authority: NonNullable<Awaited<ReturnType<typeof readHrFileAuthority>>>,
  options: { sessionId: string; targetUserId?: string; condition: string; values: (string | number | null)[];
    action?: 'employee_onboarding_media_read' | 'employee_onboarding_page_read';
    metadata?: Record<string, unknown>; i9Actor?: { env: Partial<App.RuntimeEnv> | undefined } }) {
  let guard = `(${authoritySql}) IS ? AND ${liveHrSessionSql} AND (${options.condition})`;
  const values = [authority.businessId, authority.actor, authority.proof, options.sessionId, authority.actor, ...options.values];
  try {
    if (!options.targetUserId) {
      const row = await db.prepare(`SELECT 1 AS allowed WHERE ${guard}`).bind(...values).first<{ allowed: number }>();
      return row ? 'saved' : 'changed';
    }
    const id = crypto.randomUUID(), now = Math.floor(Date.now() / 1000);
    const action = options.action ?? 'employee_onboarding_media_read', metadata = JSON.stringify(options.metadata ?? {});
    let evidence: string | null = null;
    if (options.i9Actor) {
      const prepared = await prepareI9ActorEvidence(db, options.i9Actor.env, authority.businessId, options.targetUserId,
        authority.actor, id, action, now, metadata);
      evidence = prepared.encrypted;
      guard += ` AND (${i9ActorIdentitySql}) IS ?`;
      values.push(authority.actor, prepared.proof);
    }
    const result = await db.prepare(`INSERT INTO employee_sensitive_record_audit
      (id, business_id, user_id, actor_user_id, action, ip_hash, user_agent_hash, metadata_json, created_at, i9_evidence_json)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard}`)
      .bind(id, authority.businessId, options.targetUserId, authority.actor, action,
        await hashedAuditValue(getRequestIpAddress(request)), await hashedAuditValue(request.headers.get('user-agent')),
        metadata, now, evidence, ...values).run();
    return result.meta?.changes ? 'saved' : 'changed';
  } catch {
    logOperationalError({ event: 'hr_media_read_failed', businessId: authority.businessId, metadata: { phase: 'commit' } });
    return 'unavailable';
  }
}

export async function commitHrFileWrite(db: D1, request: Request,
  authority: NonNullable<Awaited<ReturnType<typeof readHrFileAuthority>>>,
  options: { action: string; sessionId: string | null | undefined; auditId?: string; createdAt?: number; targetUserId?: string; email?: string; condition: string; values: (string | number | null)[];
    metadata: Record<string, unknown>; i9Actor?: { env: Partial<App.RuntimeEnv> | undefined };
    writes: (auditId: string, i9Evidence?: string | null) => ReturnType<D1['prepare']>[] }) {
  if (!options.sessionId) return 'changed';
  const id = options.auditId ?? crypto.randomUUID(), now = options.createdAt ?? Math.floor(Date.now() / 1000);
  try {
    let guard = `(${authoritySql}) IS ? AND ${liveHrSessionSql} AND (${options.condition})`;
    const values: (string | number | null)[] = [authority.businessId, authority.actor, authority.proof,
      options.sessionId, authority.actor, ...options.values];
    let i9Evidence: string | null = null;
    if (options.i9Actor) {
      if (!options.targetUserId) return 'changed';
      const prepared = await prepareI9ActorEvidence(db, options.i9Actor.env, authority.businessId,
        options.targetUserId, authority.actor, id, options.action, now, JSON.stringify(options.metadata));
      i9Evidence = prepared.encrypted;
      guard += ` AND (${i9ActorIdentitySql}) IS ?`;
      values.push(authority.actor, prepared.proof);
    }
    const claim = db.prepare(`INSERT INTO account_audit_logs
      (id, business_id, actor_user_id, target_user_id, action, email_hash, ip_hash, user_agent_hash, metadata_json, created_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard}`)
      .bind(id, authority.businessId, authority.actor, options.targetUserId ?? null, options.action,
        await hashedAuditValue(options.email),
        await hashedAuditValue(getRequestIpAddress(request)), await hashedAuditValue(request.headers.get('user-agent')),
        JSON.stringify(options.metadata), now, ...values);
    const results = await db.batch([claim, ...options.writes(id, i9Evidence)]);
    return results[0]?.meta?.changes ? 'saved' : 'changed';
  } catch {
    // A lost response is not evidence of a rollback. The receipt shares the complete transaction.
    try {
      const receipt = await db.prepare(`SELECT 1 FROM account_audit_logs
        WHERE id = ? AND business_id = ? AND actor_user_id = ? AND action = ?`)
        .bind(id, authority.businessId, authority.actor, options.action).first();
      if (receipt) return 'saved';
    } catch { /* Leave reference-checked cleanup to the caller; never expose raw database errors. */ }
    logOperationalError({ event: 'hr_file_write_failed', businessId: authority.businessId,
      metadata: { phase: 'commit', action: options.action } });
    return 'unavailable';
  }
}

export const hrFileWriteGuard = 'EXISTS (SELECT 1 FROM account_audit_logs WHERE id = ?)';
