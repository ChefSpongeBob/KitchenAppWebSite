import { dev } from '$app/env';
import { normalizeBusinessRole } from '#lib/auth/roles.ts';
import { isAppFeatureReleased, type AppFeatureKey } from '#lib/features/appFeatures.ts';
import { getAppBaseUrl, renderCriminiEmail, sendTransactionalEmail } from '#lib/server/email.ts';
import { logOperationalError } from '#lib/server/observability.ts';
import { workspaceExpiryAllowed } from '#lib/server/recordHolds.ts';
import {
  resolveBusinessCapabilities,
  type BusinessCapability,
  type BusinessCapabilityOverrides
} from '#lib/server/permissions.ts';

type DB = App.RuntimeEnv['DB'];

export type OperationalEventSeverity = 'info' | 'warning' | 'critical';
export type OperationalEventStatus = 'pending' | 'processing' | 'delivered' | 'failed' | 'skipped';
export type OperationalEventChannel = 'email' | 'push' | 'internal';
export type OperationalEventAttemptStatus = 'pending' | 'sent' | 'failed' | 'skipped';

export type OperationalEventRow = {
  id: string;
  business_id: string;
  event_type: string;
  category: string;
  severity: OperationalEventSeverity;
  actor_user_id: string | null;
  target_user_id: string | null;
  subject_type: string;
  subject_id: string;
  title: string;
  body: string;
  payload_json: string;
  metadata_json: string;
  dedupe_key: string | null;
  delivery_status: OperationalEventStatus;
  delivery_attempts: number;
  next_attempt_at: number | null;
  last_attempt_at: number | null;
  delivered_at: number | null;
  failed_at: number | null;
  expires_at: number | null;
  created_at: number;
  updated_at: number;
};

export type OperationalEventInput = {
  businessId: string;
  eventType: string;
  category: string;
  severity?: OperationalEventSeverity;
  actorUserId?: string | null;
  targetUserId?: string | null;
  subjectType?: string | null;
  subjectId?: string | null;
  title?: string | null;
  body?: string | null;
  payload?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
  dedupeKey?: string | null;
  nextAttemptAt?: number | null;
  expiresAt?: number | null;
  now?: number;
};

type EmailRecipient = {
  id: string;
  email: string;
  display_name: string | null;
};

type RecipientCandidateRow = EmailRecipient & {
  business_role: string;
  permission_template: string;
  permission_overrides: string | null;
  position_overrides: string | null;
};

let operationalEventSchemaEnsured = false;
let operationalEventSchemaPromise: Promise<void> | null = null;

function asText(value: string | null | undefined, maxLength: number) {
  return String(value ?? '').trim().slice(0, maxLength);
}

function safeJson(value: unknown) {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return '{}';
  }
}

function safeParseJsonObject(value: string | null | undefined) {
  try {
    const parsed = JSON.parse(value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

async function ensureOperationalEventSchema(db: DB) {
  if (!dev) {
    operationalEventSchemaEnsured = true;
    return;
  }
  if (operationalEventSchemaEnsured) return;
  if (operationalEventSchemaPromise) {
    await operationalEventSchemaPromise;
    return;
  }

  operationalEventSchemaPromise = (async () => {
    await db
      .prepare(
        `
        CREATE TABLE IF NOT EXISTS operational_events (
          id TEXT PRIMARY KEY,
          business_id TEXT NOT NULL,
          event_type TEXT NOT NULL,
          category TEXT NOT NULL,
          severity TEXT NOT NULL DEFAULT 'info',
          actor_user_id TEXT,
          target_user_id TEXT,
          subject_type TEXT NOT NULL DEFAULT '',
          subject_id TEXT NOT NULL DEFAULT '',
          title TEXT NOT NULL DEFAULT '',
          body TEXT NOT NULL DEFAULT '',
          payload_json TEXT NOT NULL DEFAULT '{}',
          metadata_json TEXT NOT NULL DEFAULT '{}',
          dedupe_key TEXT,
          delivery_status TEXT NOT NULL DEFAULT 'pending',
          delivery_attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt_at INTEGER,
          last_attempt_at INTEGER,
          delivered_at INTEGER,
          failed_at INTEGER,
          expires_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
        `
      )
      .run();
    await db
      .prepare(
        `
        CREATE UNIQUE INDEX IF NOT EXISTS idx_operational_events_business_dedupe
        ON operational_events(business_id, dedupe_key)
        WHERE dedupe_key IS NOT NULL
        `
      )
      .run();
    await db
      .prepare(
        `
        CREATE INDEX IF NOT EXISTS idx_operational_events_business_status_next
        ON operational_events(business_id, delivery_status, next_attempt_at, created_at)
        `
      )
      .run();
    await db
      .prepare(
        `
        CREATE INDEX IF NOT EXISTS idx_operational_events_retention
        ON operational_events(delivery_status, expires_at, created_at)
        `
      )
      .run();
    await db
      .prepare(
        `
        CREATE TABLE IF NOT EXISTS operational_event_delivery_attempts (
          id TEXT PRIMARY KEY,
          event_id TEXT NOT NULL,
          business_id TEXT NOT NULL,
          channel TEXT NOT NULL,
          status TEXT NOT NULL,
          provider_message_id TEXT,
          error_message TEXT,
          attempted_at INTEGER NOT NULL
        )
        `
      )
      .run();
    operationalEventSchemaEnsured = true;
  })();

  await operationalEventSchemaPromise;
}

export async function recordOperationalEvent(db: DB, input: OperationalEventInput) {
  await ensureOperationalEventSchema(db);

  const businessId = asText(input.businessId, 80);
  const eventType = asText(input.eventType, 120);
  const category = asText(input.category, 80);
  if (!businessId || !eventType || !category) return null;

  const now = input.now ?? Math.floor(Date.now() / 1000);
  const id = crypto.randomUUID();
  const dedupeKey = asText(input.dedupeKey, 240) || null;

  const stored = await db
    .prepare(
      `
      INSERT INTO operational_events (
        id,
        business_id,
        event_type,
        category,
        severity,
        actor_user_id,
        target_user_id,
        subject_type,
        subject_id,
        title,
        body,
        payload_json,
        metadata_json,
        dedupe_key,
        delivery_status,
        delivery_attempts,
        next_attempt_at,
        expires_at,
        created_at,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)
      ON CONFLICT(business_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO UPDATE SET
        payload_json = excluded.payload_json,
        metadata_json = excluded.metadata_json,
        updated_at = excluded.updated_at
      RETURNING id
      `
    )
    .bind(
      id,
      businessId,
      eventType,
      category,
      input.severity ?? 'info',
      asText(input.actorUserId, 80) || null,
      asText(input.targetUserId, 80) || null,
      asText(input.subjectType, 80),
      asText(input.subjectId, 120),
      asText(input.title, 180),
      asText(input.body, 500),
      safeJson(input.payload),
      safeJson(input.metadata),
      dedupeKey,
      input.nextAttemptAt ?? now,
      input.expiresAt ?? now + 60 * 60 * 24 * 90,
      now,
      now
    )
    .first<{ id: string }>();

  return stored?.id ?? null;
}

export async function recordOperationalEventBestEffort(
  db: DB,
  input: OperationalEventInput,
  request?: Request
) {
  try {
    return await recordOperationalEvent(db, input);
  } catch (error) {
    logOperationalError({
      event: 'operational_event_record_failed',
      request,
      businessId: input.businessId,
      userId: input.actorUserId ?? null,
      error,
      metadata: {
        type: input.eventType,
        source: input.category
      }
    });
    return null;
  }
}

export async function loadPendingOperationalEvents(
  db: DB,
  businessId: string,
  limit = 100,
  now = Math.floor(Date.now() / 1000)
) {
  await ensureOperationalEventSchema(db);
  const cappedLimit = Math.max(1, Math.min(250, Math.floor(limit)));
  const rows = await db
    .prepare(
      `
      SELECT *
      FROM operational_events
      WHERE business_id = ?
        AND delivery_status = 'pending'
        AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
      ORDER BY created_at ASC
      LIMIT ?
      `
    )
    .bind(businessId, now, cappedLimit)
    .all<OperationalEventRow>();

  return rows.results ?? [];
}

export async function loadReadyOperationalEvents(
  db: DB,
  limit = 100,
  now = Math.floor(Date.now() / 1000)
) {
  await ensureOperationalEventSchema(db);
  const cappedLimit = Math.max(1, Math.min(250, Math.floor(limit)));
  const rows = await db
    .prepare(
      `
      SELECT *
      FROM operational_events
      WHERE delivery_status = 'pending'
        AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
      ORDER BY created_at ASC
      LIMIT ?
      `
    )
    .bind(now, cappedLimit)
    .all<OperationalEventRow>();

  return rows.results ?? [];
}

async function claimOperationalEvent(db: DB, event: OperationalEventRow, now: number) {
  const result = await db
    .prepare(
      `
      UPDATE operational_events
      SET delivery_status = 'processing',
          last_attempt_at = ?,
          updated_at = ?
      WHERE id = ?
        AND business_id = ?
        AND delivery_status = 'pending'
        AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
      `
    )
    .bind(now, now, event.id, event.business_id, now)
    .run();

  return Number(result.meta?.changes ?? 0) > 0;
}

export async function releaseStaleOperationalEvents(
  db: DB,
  processingTimeoutSeconds = 600,
  batchSize = 100,
  now = Math.floor(Date.now() / 1000)
) {
  await ensureOperationalEventSchema(db);
  const timeoutAt = now - Math.max(60, processingTimeoutSeconds);
  const cappedBatch = Math.max(1, Math.min(250, Math.floor(batchSize)));
  const stale = await db
    .prepare(
      `
      SELECT id, business_id
      FROM operational_events
      WHERE delivery_status = 'processing'
        AND last_attempt_at IS NOT NULL
        AND last_attempt_at < ?
      ORDER BY last_attempt_at ASC
      LIMIT ?
      `
    )
    .bind(timeoutAt, cappedBatch)
    .all<{ id: string; business_id: string }>();

  const rows = stale.results ?? [];
  if (rows.length === 0) return 0;
  await db.batch(
    rows.map((row) =>
      db
        .prepare(
          `
          UPDATE operational_events
          SET delivery_status = 'pending',
              next_attempt_at = ?,
              updated_at = ?
          WHERE id = ?
            AND business_id = ?
            AND delivery_status = 'processing'
          `
        )
        .bind(now, now, row.id, row.business_id)
    )
  );
  return rows.length;
}

export async function recordOperationalDeliveryAttempt(
  db: DB,
  args: {
    eventId: string;
    businessId: string;
    channel: OperationalEventChannel;
    status: OperationalEventAttemptStatus;
    providerMessageId?: string | null;
    errorMessage?: string | null;
    deliveryStatusOverride?: OperationalEventStatus;
    nextAttemptAt?: number | null;
    now?: number;
  }
) {
  await ensureOperationalEventSchema(db);
  const now = args.now ?? Math.floor(Date.now() / 1000);
  const attempt = db
    .prepare(
      `
      INSERT INTO operational_event_delivery_attempts (
        id, event_id, business_id, channel, status, provider_message_id, error_message, attempted_at
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM operational_events WHERE id = ? AND business_id = ?)
      `
    )
    .bind(
      crypto.randomUUID(),
      args.eventId,
      args.businessId,
      args.channel,
      args.status,
      args.providerMessageId ?? null,
      asText(args.errorMessage, 500) || null,
      now,
      args.eventId,
      args.businessId
    );

  const deliveryStatus: OperationalEventStatus =
    args.deliveryStatusOverride ??
    (args.status === 'sent' ? 'delivered' : args.status === 'failed' ? 'failed' : args.status);

  const update = db
    .prepare(
      `
      UPDATE operational_events
      SET delivery_status = ?,
          delivery_attempts = delivery_attempts + 1,
          next_attempt_at = ?,
          last_attempt_at = ?,
          delivered_at = CASE WHEN ? = 'delivered' THEN ? ELSE delivered_at END,
          failed_at = CASE WHEN ? = 'failed' THEN ? ELSE failed_at END,
          updated_at = ?
      WHERE id = ? AND business_id = ?
      `
    )
    .bind(
      deliveryStatus,
      args.nextAttemptAt ?? null,
      now,
      deliveryStatus,
      now,
      deliveryStatus,
      now,
      now,
      args.eventId,
      args.businessId
    );
  await db.batch([attempt, update]);
}

function textValue(value: unknown, fallback = '') {
  const text = String(value ?? '').trim();
  return text || fallback;
}

function boolLabel(value: unknown) {
  return value ? 'yes' : 'no';
}

function planLabel(value: unknown) {
  const normalized = textValue(value, 'selected').toLowerCase();
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

function eventBodyFromPayload(event: OperationalEventRow) {
  const payload = safeParseJsonObject(event.payload_json);
  const department = textValue(payload.department, 'the schedule');
  const weekStart = textValue(payload.weekStart);
  const sectionTitle = textValue(payload.sectionTitle, 'A list');
  const count = textValue(payload.updatedCount ?? payload.inserted);

  switch (event.event_type) {
    case 'schedule.published':
      return weekStart
        ? `The schedule for ${weekStart} has been published.`
        : 'A new schedule has been published.';
    case 'schedule.time_off.requested':
      return `A time off request was submitted for ${textValue(payload.startDate, 'the selected dates')}.`;
    case 'schedule.time_off.approved':
      return 'Your time off request was approved.';
    case 'schedule.time_off.declined':
      return 'Your time off request was declined.';
    case 'schedule.shift.offered':
      return `A ${department} shift was offered.`;
    case 'schedule.shift.requested':
      return `A ${department} shift request is ready for review.`;
    case 'schedule.open_shift.requested':
      return `An open ${department} shift was requested.`;
    case 'schedule.shift_request.approved':
      return `Your ${department} shift request was approved.`;
    case 'schedule.shift_request.declined':
      return `A ${department} shift request was declined.`;
    case 'schedule.open_shift_request.approved':
      return `Your open ${department} shift request was approved.`;
    case 'schedule.open_shift_request.declined':
      return `An open ${department} shift request was declined.`;
    case 'onboarding.package.sent':
      return 'Your onboarding package is ready.';
    case 'onboarding.package.submitted':
      return 'An onboarding packet was submitted for review.';
    case 'onboarding.package.returned':
      return 'Your onboarding packet was returned with a correction request.';
    case 'onboarding.item.submitted':
      return 'An onboarding item was submitted for review.';
    case 'onboarding.item.approved':
      return 'An onboarding item was approved.';
    case 'onboarding.item.changes_requested':
      return 'Changes were requested on an onboarding item.';
    case 'onboarding.package.approved':
      return 'Your onboarding package has been approved.';
    case 'billing.conversion.queued':
      return `${planLabel(payload.planTier)} billing is queued for store activation.`;
    case 'billing.conversion.completed':
      return `${planLabel(payload.planTier)} billing is active.`;
    case 'billing.workspace.canceled':
      return 'Workspace cancellation was requested.';
    default:
      if (event.event_type.startsWith('list.') && event.event_type.endsWith('.submitted')) {
        return count ? `${sectionTitle} was submitted with ${count} updates.` : `${sectionTitle} was submitted.`;
      }
      if (event.event_type.startsWith('list.') && event.event_type.endsWith('.item_completed')) {
        return 'A list item was completed.';
      }
      if (event.event_type.startsWith('list.') && event.event_type.endsWith('.completed')) {
        return `${sectionTitle} is complete.`;
      }
      if (event.event_type.startsWith('billing.store_purchase.')) {
        return `${planLabel(payload.store)} purchase event recorded for ${textValue(payload.productId, 'a product')}.`;
      }
      return '';
  }
}

function parseEventText(event: OperationalEventRow) {
  const title = asText(event.title || event.event_type.replace(/\./g, ' '), 180);
  const body = asText(event.body || eventBodyFromPayload(event) || 'Crimini has an operational update ready.', 500);
  return { title, body };
}

function parseCapabilityOverrides(value: string | null | undefined): BusinessCapabilityOverrides {
  const overrides: BusinessCapabilityOverrides = {};
  for (const pair of String(value ?? '').split(',')) {
    const [permission, enabled] = pair.split(':');
    const key = permission?.trim() as BusinessCapability;
    if (!key) continue;
    overrides[key] = enabled === '1';
  }
  return overrides;
}

async function loadRecipientCandidates(db: DB, businessId: string) {
  const rows = await db
    .prepare(
      `
      SELECT
        u.id,
        u.email,
        u.display_name,
        COALESCE(bu.role, 'staff') AS business_role,
        COALESCE(bp.base_template, bu.permission_template, bu.role, 'staff') AS permission_template,
        (SELECT GROUP_CONCAT(erp.permission_key || ':' || erp.is_enabled) FROM employee_role_permissions erp
          WHERE erp.business_id = bu.business_id AND erp.user_id = bu.user_id) AS permission_overrides,
        (SELECT GROUP_CONCAT(bpp.permission_key || ':' || bpp.is_enabled) FROM business_position_permissions bpp
          WHERE bpp.business_id = bu.business_id AND bpp.position_id = bp.id) AS position_overrides
      FROM users u
      JOIN business_users bu
        ON bu.user_id = u.id
        AND bu.business_id = ?
        AND bu.is_active = 1
      LEFT JOIN user_preferences up
        ON up.user_id = u.id
      LEFT JOIN business_positions bp ON bp.id = bu.position_id AND bp.business_id = bu.business_id
      WHERE COALESCE(u.is_active, 1) = 1
		AND COALESCE(up.email_updates, 0) = 1
		AND up.email_updates_consented_at IS NOT NULL
        AND u.email IS NOT NULL
        AND trim(u.email) <> ''
      ORDER BY COALESCE(u.display_name, u.email) ASC
      `
    )
    .bind(businessId)
    .all<RecipientCandidateRow>();

  return rows.results ?? [];
}

function recipientHasCapability(row: RecipientCandidateRow, capability: BusinessCapability) {
  const capabilities = resolveBusinessCapabilities(
    row.business_role,
    row.permission_template,
    parseCapabilityOverrides(row.permission_overrides),
    parseCapabilityOverrides(row.position_overrides)
  );
  return capabilities.includes(capability);
}

async function loadRecipientsWithCapability(db: DB, event: OperationalEventRow, capability: BusinessCapability) {
  const candidates = await loadRecipientCandidates(db, event.business_id);
  return candidates
    .filter((row) => recipientHasCapability(row, capability))
    .map(({ id, email, display_name }) => ({ id, email, display_name }));
}

async function loadOnboardingReviewRecipients(db: DB, event: OperationalEventRow) {
  const candidates = (await loadRecipientCandidates(db, event.business_id)).filter(
    (row) => row.id !== event.actor_user_id && recipientHasCapability(row, 'review_onboarding')
  );
  if (candidates.length === 0) return [];

  const departmentRows = await db
    .prepare(
      `
      SELECT user_id, department
      FROM user_schedule_departments
      WHERE business_id = ?
      `
    )
    .bind(event.business_id)
    .all<{ user_id: string; department: string }>();
  const departmentsByUser = new Map<string, Set<string>>();
  for (const row of departmentRows.results ?? []) {
    const department = String(row.department ?? '').trim();
    if (!department) continue;
    const current = departmentsByUser.get(row.user_id) ?? new Set<string>();
    current.add(department);
    departmentsByUser.set(row.user_id, current);
  }

  const employeeDepartments = event.target_user_id
    ? departmentsByUser.get(event.target_user_id) ?? new Set<string>()
    : new Set<string>();
  const departmentScopedTemplates = new Set(['foh_manager', 'boh_manager', 'hourly_manager', 'shift_lead']);

  return candidates
    .filter((row) => {
      const role = normalizeBusinessRole(row.business_role);
      if (role === 'owner') return true;
      const managerDepartments = departmentsByUser.get(row.id) ?? new Set<string>();
      const assignedManager = role === 'manager' && managerDepartments.size > 0;
      if (!assignedManager && !departmentScopedTemplates.has(row.permission_template)) return true;
      if (employeeDepartments.size === 0) return false;
      return Array.from(managerDepartments).some((department) => employeeDepartments.has(department));
    })
    .map(({ id, email, display_name }) => ({ id, email, display_name }));
}

function uniqueRecipients(...groups: EmailRecipient[][]) {
  const byId = new Map<string, EmailRecipient>();
  for (const group of groups) {
    for (const recipient of group) {
      if (!recipient.id || byId.has(recipient.id)) continue;
      byId.set(recipient.id, recipient);
    }
  }
  return Array.from(byId.values());
}

async function loadRecipientsForScheduleDepartment(db: DB, event: OperationalEventRow) {
  const payload = safeParseJsonObject(event.payload_json);
  const department = textValue(payload.department);
  if (!department) return [];

  const rows = await db
    .prepare(
      `
      SELECT
        u.id,
        u.email,
        u.display_name
      FROM users u
      JOIN business_users bu
        ON bu.user_id = u.id
        AND bu.business_id = ?
        AND bu.is_active = 1
      JOIN user_schedule_departments usd
        ON usd.user_id = u.id
        AND usd.business_id = bu.business_id
        AND usd.department = ?
      LEFT JOIN user_preferences up
        ON up.user_id = u.id
      WHERE COALESCE(u.is_active, 1) = 1
		AND COALESCE(up.email_updates, 0) = 1
		AND up.email_updates_consented_at IS NOT NULL
        AND u.email IS NOT NULL
        AND trim(u.email) <> ''
        AND (? IS NULL OR u.id <> ?)
      GROUP BY u.id, u.email, u.display_name
      ORDER BY COALESCE(u.display_name, u.email) ASC
      `
    )
    .bind(event.business_id, department, event.actor_user_id, event.actor_user_id)
    .all<EmailRecipient>();

  return rows.results ?? [];
}

async function loadAllBusinessRecipients(db: DB, event: OperationalEventRow) {
  const candidates = await loadRecipientCandidates(db, event.business_id);
  const payload = safeParseJsonObject(event.payload_json);
  if (!Object.hasOwn(payload, 'departments')) {
    return candidates.map(({ id, email, display_name }) => ({ id, email, display_name }));
  }
  const departments = Array.isArray(payload.departments)
    ? payload.departments.filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    : [];
  if (departments.length === 0 || !/^\d{4}-\d{2}-\d{2}$/.test(String(payload.weekStart ?? ''))) return [];
  const scope = JSON.stringify(departments);
  const rows = await db.prepare(`
    SELECT user_id, 1 AS assigned, CASE WHEN department IN (SELECT value FROM json_each(?)) THEN 1 ELSE 0 END AS affected
    FROM user_schedule_departments WHERE business_id = ?
    UNION ALL
    SELECT s.user_id, 0 AS assigned, 1 AS affected FROM schedule_shifts s
    JOIN schedule_weeks w ON w.id = s.week_id AND w.business_id = s.business_id
    WHERE s.business_id = ? AND w.week_start = ? AND w.status = 'published'
      AND s.department IN (SELECT value FROM json_each(?))
  `).bind(scope, event.business_id, event.business_id, String(payload.weekStart), scope)
    .all<{ user_id: string; assigned: number; affected: number }>();
  const assigned = new Set(rows.results.filter(row => row.assigned === 1).map(row => row.user_id));
  const affected = new Set(rows.results.filter(row => row.affected === 1).map(row => row.user_id));
  return candidates.filter(row => row.business_role === 'owner' || affected.has(row.id) ||
    (!assigned.has(row.id) && recipientHasCapability(row, 'manage_schedule')))
    .map(({ id, email, display_name }) => ({ id, email, display_name }));
}

async function loadTargetRecipient(db: DB, event: OperationalEventRow): Promise<EmailRecipient[]> {
  if (!event.target_user_id) return [];
  const essentialPacketMessage = ['onboarding.package.sent', 'onboarding.package.approved', 'onboarding.package.returned'].includes(event.event_type);
  return db
    .prepare(
      `
      SELECT
        u.id,
        u.email,
        u.display_name
      FROM users u
      JOIN business_users bu
        ON bu.user_id = u.id
        AND bu.business_id = ?
        AND bu.is_active = 1
      LEFT JOIN user_preferences up
        ON up.user_id = u.id
      WHERE u.id = ?
        AND COALESCE(u.is_active, 1) = 1
        AND (? = 1 OR (COALESCE(up.email_updates, 0) = 1 AND up.email_updates_consented_at IS NOT NULL))
        AND u.email IS NOT NULL
        AND trim(u.email) <> ''
      LIMIT 1
      `
    )
    .bind(event.business_id, event.target_user_id, essentialPacketMessage ? 1 : 0)
    .first<EmailRecipient>()
    .then((recipient) => (recipient?.email ? [recipient] : []));
}

async function loadEventEmailRecipients(db: DB, event: OperationalEventRow) {
  // Temperature monitoring is delivered through native push/SMS, never email.
  if (event.category === 'temperature' || event.event_type.startsWith('temperature.')) {
    return [];
  }

  if (event.event_type === 'schedule.published') {
    return loadAllBusinessRecipients(db, event);
  }

  if (
    [
      'schedule.time_off.requested',
      'schedule.open_shift.requested'
    ].includes(event.event_type)
  ) {
    return loadRecipientsWithCapability(db, event, 'manage_schedule');
  }

  if (event.event_type === 'schedule.shift.offered' && !event.target_user_id) {
    return loadRecipientsForScheduleDepartment(db, event);
  }

  if (event.event_type === 'schedule.shift.requested' && event.target_user_id) {
    return uniqueRecipients(
      await loadTargetRecipient(db, event),
      await loadRecipientsWithCapability(db, event, 'manage_schedule')
    );
  }

  if (event.event_type === 'onboarding.package.submitted') {
    return loadOnboardingReviewRecipients(db, event);
  }

  if (
    event.event_type.startsWith('list.') &&
    (event.event_type.endsWith('.submitted') ||
      event.event_type.endsWith('.item_completed') ||
      event.event_type.endsWith('.completed'))
  ) {
    return loadRecipientsWithCapability(db, event, 'manage_content');
  }

  if (event.event_type.startsWith('billing.')) {
    return loadRecipientsWithCapability(db, event, 'manage_billing');
  }

  return loadTargetRecipient(db, event);
}

function eventEmailAction(event: OperationalEventRow, env: Partial<App.RuntimeEnv> | undefined) {
  const baseUrl = getAppBaseUrl('https://criminiops.com', env);
  if (event.event_type === 'onboarding.package.submitted' && event.target_user_id) {
    return {
      label: 'Review onboarding',
      url: `${baseUrl}/admin/users/${encodeURIComponent(event.target_user_id)}?section=onboarding`
    };
  }
  if (event.event_type.startsWith('onboarding.')) {
    return { label: 'Open onboarding', url: `${baseUrl}/onboarding` };
  }
  if (
    event.event_type.startsWith('schedule.') &&
    (event.event_type === 'schedule.published' ||
      event.event_type.includes('approved') ||
      event.event_type.includes('declined'))
  ) {
    return { label: 'View schedule', url: `${baseUrl}/my-schedule` };
  }
  if (event.event_type.startsWith('schedule.')) {
    return { label: 'Open scheduling', url: `${baseUrl}/schedule` };
  }
  if (event.event_type.startsWith('billing.')) {
    return { label: 'Open billing', url: `${baseUrl}/billing` };
  }
  if (event.event_type.startsWith('list.')) {
    return { label: 'Open lists', url: `${baseUrl}/lists` };
  }
  return null;
}

function retryDelaySeconds(attemptNumber: number) {
  const delays = [60, 300, 900, 3600, 10800, 21600];
  return delays[Math.min(Math.max(0, attemptNumber - 1), delays.length - 1)];
}

async function deliverEventByEmail(
  db: DB,
  env: Partial<App.RuntimeEnv> | undefined,
  event: OperationalEventRow
) {
  if (event.event_type === 'onboarding.package.sent' && safeParseJsonObject(event.payload_json).emailSentDirectly === true) {
    return { status: 'skipped' as const, reason: 'Packet email was already delivered by the send action.' };
  }
  const recipients = await loadEventEmailRecipients(db, event);
  if (recipients.length === 0) {
    return { status: 'skipped' as const, reason: 'No opted-in email recipients.' };
  }

  const { title, body } = parseEventText(event);
  const action = eventEmailAction(event, env);

  const providerIds: string[] = [];
  const failures: string[] = [];
  for (const recipient of recipients) {
    const name = recipient.display_name?.trim() || 'there';
    const result = await sendTransactionalEmail({
      env,
      to: recipient.email,
      subject: title,
      html: renderCriminiEmail({
        title,
        body: `Hi ${name}, ${body}`,
        actionLabel: action?.label,
        actionUrl: action?.url
      }),
      text: [
        `Hi ${name},`,
        '',
        title,
        body,
        ...(action ? ['', `${action.label}: ${action.url}`] : [])
      ].join('\n'),
      idempotencyKey: `operational/${event.id}/email/${recipient.id}`
    });

    if (result.sent) {
      if (result.id) providerIds.push(result.id);
    } else {
      // Eligible recipients must retain bounded retries when the mail transport is unconfigured.
      failures.push(result.reason ?? 'Email delivery failed.');
    }
  }

  if (failures.length > 0) {
    return { status: 'failed' as const, reason: failures[0] };
  }
  if (providerIds.length > 0) {
    return { status: 'sent' as const, providerMessageId: providerIds.slice(0, 10).join(',') };
  }
  return { status: 'failed' as const, reason: 'Email provider did not confirm acceptance.' };
}

type ProcessOperationalEventsArgs = {
  env?: Partial<App.RuntimeEnv>;
  request?: Request;
  limit?: number;
  maxAttempts?: number;
  now?: number;
};

function eventFeature(event: OperationalEventRow): AppFeatureKey | null {
  if (event.event_type.startsWith('schedule.')) return 'scheduling';
  if (event.event_type.startsWith('list.')) return 'lists';
  if (event.event_type.startsWith('todo.')) return 'todo';
  if (event.category === 'temperature' || event.event_type.startsWith('temperature.')) return 'temps';
  if (event.event_type.startsWith('waste.')) return 'waste_tracker';
  if (event.event_type.startsWith('announcement.')) return 'announcements';
  return null;
}

export async function processOperationalEvents(db: DB, args: ProcessOperationalEventsArgs = {}) {
  await ensureOperationalEventSchema(db);
  const now = args.now ?? Math.floor(Date.now() / 1000);
  const maxAttempts = Math.max(1, Math.min(12, Math.floor(args.maxAttempts ?? 6)));
  const limit = Math.max(1, Math.min(100, Math.floor(args.limit ?? 50)));
  const released = await releaseStaleOperationalEvents(db, 600, limit, now);
  const events = await loadReadyOperationalEvents(db, limit, now);
  const disabled = events.length ? await db.prepare(`SELECT business_id, feature_key
    FROM app_feature_flags_business WHERE mode = 'off'
    AND business_id IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify([...new Set(events.map((event) => event.business_id))]))
    .all<{ business_id: string; feature_key: string }>() : { results: [] };
  const disabledFeatures = new Set((disabled.results ?? []).map((row) => `${row.business_id}:${row.feature_key}`));
  const summary = {
    checked: events.length,
    claimed: 0,
    delivered: 0,
    skipped: 0,
    failed: 0,
    retrying: 0,
    released
  };

  for (const event of events) {
    const claimed = await claimOperationalEvent(db, event, now);
    if (!claimed) continue;
    summary.claimed += 1;

    try {
      const feature = eventFeature(event);
      const delivery = event.expires_at !== null && event.expires_at <= now
        ? { status: 'skipped' as const, reason: 'Event expired before delivery.' }
        : feature && (!isAppFeatureReleased(feature) || disabledFeatures.has(`${event.business_id}:${feature}`))
        ? { status: 'skipped' as const, reason: 'Feature disabled for this workspace.' }
        : await deliverEventByEmail(db, args.env, event);
      if (delivery.status === 'sent') {
        summary.delivered += 1;
        await recordOperationalDeliveryAttempt(db, {
          eventId: event.id,
          businessId: event.business_id,
          channel: 'email',
          status: 'sent',
          providerMessageId: delivery.providerMessageId,
          now
        });
        continue;
      }

      if (delivery.status === 'skipped') {
        summary.skipped += 1;
        await recordOperationalDeliveryAttempt(db, {
          eventId: event.id,
          businessId: event.business_id,
          channel: 'email',
          status: 'skipped',
          errorMessage: delivery.reason,
          now
        });
        continue;
      }

      const nextAttemptNumber = (event.delivery_attempts ?? 0) + 1;
      const finalFailure = nextAttemptNumber >= maxAttempts;
      if (finalFailure) summary.failed += 1;
      else summary.retrying += 1;

      await recordOperationalDeliveryAttempt(db, {
        eventId: event.id,
        businessId: event.business_id,
        channel: 'email',
        status: 'failed',
        errorMessage: delivery.reason,
        deliveryStatusOverride: finalFailure ? 'failed' : 'pending',
        nextAttemptAt: finalFailure ? null : now + retryDelaySeconds(nextAttemptNumber),
        now
      });
    } catch (error) {
      const nextAttemptNumber = (event.delivery_attempts ?? 0) + 1;
      const finalFailure = nextAttemptNumber >= maxAttempts;
      if (finalFailure) summary.failed += 1;
      else summary.retrying += 1;
      logOperationalError({
        event: 'operational_event_delivery_failed',
        request: args.request,
        businessId: event.business_id,
        userId: event.target_user_id,
        error,
        metadata: {
          type: event.event_type,
          source: event.category
        }
      });
      await recordOperationalDeliveryAttempt(db, {
        eventId: event.id,
        businessId: event.business_id,
        channel: 'internal',
        status: 'failed',
        errorMessage: error instanceof Error ? error.message : 'Delivery processor failed.',
        deliveryStatusOverride: finalFailure ? 'failed' : 'pending',
        nextAttemptAt: finalFailure ? null : now + retryDelaySeconds(nextAttemptNumber),
        now
      });
    }
  }

  return summary;
}

export async function cleanupOperationalEvents(
  db: DB,
  businessId: string,
  batchSize = 250,
  now = Math.floor(Date.now() / 1000)
) {
  await ensureOperationalEventSchema(db);
  const cappedBatch = Math.max(1, Math.min(500, Math.floor(batchSize)));
  const expired = await db
    .prepare(
      `
      SELECT id
      FROM operational_events
      WHERE business_id = ?
        AND expires_at IS NOT NULL
        AND expires_at < ?
        AND delivery_status IN ('delivered', 'failed', 'skipped')
        AND ${workspaceExpiryAllowed('operational_events.business_id')}
      ORDER BY expires_at ASC
      LIMIT ?
      `
    )
    .bind(businessId, now, cappedBatch)
    .all<{ id: string }>();

  const ids = (expired.results ?? []).map((row) => row.id);
  if (ids.length === 0) return 0;
  const deleted = await db.batch(ids.map((id) => db.prepare(`DELETE FROM operational_events WHERE id = ? AND business_id = ?
    AND ${workspaceExpiryAllowed('operational_events.business_id')} RETURNING id`).bind(id, businessId)));
  return deleted.reduce((total, row) => total + row.results.length, 0);
}
