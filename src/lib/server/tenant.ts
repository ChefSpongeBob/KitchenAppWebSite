import { dev } from '$app/env';

type D1 = App.RuntimeEnv['DB'];

const TENANT_TABLES = [
  'account_audit_logs',
  'platform_support_requests',
  'platform_support_messages',
  'todos',
  'todo_assignments',
  'todo_completion_log',
  'recipes',
  'documents',
  'document_media_cleanup_retries',
  'vendor_resources',
  'whiteboard_posts',
  'whiteboard_review',
  'whiteboard_votes',
  'list_sections',
  'list_items',
  'checklist_sections',
  'checklist_items',
  'checklist_completed_runs',
  'checklist_completed_run_items',
  'item_attachments',
  'list_submission_batches',
  'list_submission_items',
  'list_item_activity_events',
  'announcements',
  'announcement_history',
  'announcement_editors',
  'employee_spotlight',
  'admin_reminders',
  'daily_specials',
  'daily_specials_editors',
  'sensor_nodes',
  'temps',
  'temperature_sensor_settings',
  'temperature_sensor_nodes',
  'temperature_alert_events',
  'schedule_weeks',
  'schedule_draft_shifts',
  'schedule_draft_week_team',
  'schedule_draft_open_shifts',
  'schedule_shifts',
  'schedule_week_team',
  'schedule_shift_offers',
  'schedule_open_shifts',
  'schedule_open_shift_requests',
  'schedule_templates',
  'schedule_template_shifts',
  'schedule_labor_targets',
  'schedule_preferences',
  'schedule_role_definitions',
  'schedule_departments',
  'schedule_publish_history',
  'schedule_shift_history',
  'user_schedule_departments',
  'user_schedule_role_settings',
  'user_schedule_roles',
  'user_schedule_availability',
  'user_schedule_availability_requests',
  'user_schedule_time_off_requests',
  'creator_category_registry',
  'business_invites',
  'business_positions',
  'business_position_permissions',
  'business_lifecycle_snapshots',
  'business_users',
  'business_ownership_transfers',
  'account_business_closures',
  'employee_certifications',
  'employee_compliance_documents',
  'employee_compliance_requirements',
  'employee_document_access_audit',
  'employee_employment_records',
  'business_hr_settings',
  'employee_i9_verifications',
  'employee_i9_document_copies',
  'employee_onboarding_invite_requirements',
  'employee_profiles',
  'employee_profile_edit_requests',
  'employee_onboarding_packages',
  'employee_onboarding_items',
  'employee_onboarding_sensitive_snapshots',
  'employee_onboarding_revisions',
  'employee_onboarding_template_items',
  'employee_pos_permissions',
  'employee_role_permissions',
  'employee_sensitive_record_audit',
  'employee_sensitive_record_vault',
  'employee_verification_checks',
  'business_trials',
  'store_billing_placeholders',
  'business_store_entitlements',
  'store_purchase_events',
  'operational_events',
  'operational_event_delivery_attempts',
  'push_notification_devices',
  'legal_agreements',
  'app_feature_flags_business',
  'iot_devices',
  'trial_identity_claims',
  'waste_logs'
];

let tenantSchemaEnsured = false;
let tenantSchemaPromise: Promise<void> | null = null;
const processedTenantTables = new Set<string>();
const backfilledTenantTables = new Set<string>();

export type TenantSchemaIssue = {
  table: string;
  issue: 'missing_table' | 'missing_business_id' | 'missing_required_column';
  column?: string;
};

const REQUIRED_TABLE_COLUMNS: Record<string, string[]> = {
  temps: ['humidity_pct', 'packet_sequence', 'wake_nonce', 'lqi'],
  temperature_sensor_nodes: ['humidity_pct', 'packet_sequence', 'wake_nonce', 'lqi']
};

function safeIdentifier(value: string) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(value)) {
    throw new Error(`Unsafe SQL identifier: ${value}`);
  }
  return value;
}

async function tableExists(db: D1, tableName: string) {
  const row = await db
    .prepare(
      `
      SELECT name
      FROM sqlite_master
      WHERE type = 'table' AND name = ?
      LIMIT 1
      `
    )
    .bind(tableName)
    .first<{ name: string }>();
  return Boolean(row?.name);
}

async function hasColumn(db: D1, tableName: string, columnName: string) {
  const table = safeIdentifier(tableName);
  const rows = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
  return (rows.results ?? []).some((row) => row.name === columnName);
}

async function ensureBusinessColumn(db: D1, tableName: string) {
  const table = safeIdentifier(tableName);
  if (processedTenantTables.has(table)) return;
  if (!(await tableExists(db, table))) return;
  if (!(await hasColumn(db, table, 'business_id'))) {
    await db.prepare(`ALTER TABLE ${table} ADD COLUMN business_id TEXT`).run();
  }
  await db
    .prepare(`CREATE INDEX IF NOT EXISTS idx_${table}_business_id ON ${table}(business_id)`)
    .run();
  processedTenantTables.add(table);
}

export async function singleActiveBusinessId(db: D1) {
  if (!(await tableExists(db, 'businesses'))) return null;
  const rows = await db
    .prepare(
      `
      SELECT id
      FROM businesses
      WHERE COALESCE(status, 'active') = 'active'
      ORDER BY created_at ASC
      LIMIT 2
      `
    )
    .all<{ id: string }>();
  const businesses = rows.results ?? [];
  return businesses.length === 1 ? businesses[0].id : null;
}

async function backfillSingleBusinessRows(db: D1) {
  const businessId = await singleActiveBusinessId(db);
  if (!businessId) return;

  for (const tableName of TENANT_TABLES) {
    const table = safeIdentifier(tableName);
    if (backfilledTenantTables.has(table)) continue;
    if (!(await tableExists(db, table))) continue;
    if (!(await hasColumn(db, table, 'business_id'))) continue;
    await db.prepare(`UPDATE ${table} SET business_id = ? WHERE business_id IS NULL`).bind(businessId).run();
    backfilledTenantTables.add(table);
  }
}

export async function verifyTenantSchema(db: D1) {
  const issues: TenantSchemaIssue[] = [];

  for (const tableName of TENANT_TABLES) {
    const table = safeIdentifier(tableName);
    if (!(await tableExists(db, table))) {
      issues.push({ table, issue: 'missing_table' });
      continue;
    }
    if (!(await hasColumn(db, table, 'business_id'))) {
      issues.push({ table, issue: 'missing_business_id' });
    }
    for (const column of REQUIRED_TABLE_COLUMNS[table] ?? []) {
      if (!(await hasColumn(db, table, column))) {
        issues.push({ table, issue: 'missing_required_column', column });
      }
    }
  }

  return issues;
}

export async function ensureTenantSchema(db: D1, force = false) {
  if (!dev) {
    tenantSchemaEnsured = true;
    return;
  }

  if (!force && tenantSchemaEnsured) return;
  if (!force && tenantSchemaPromise) {
    await tenantSchemaPromise;
    return;
  }

  const run = async () => {
    for (const tableName of TENANT_TABLES) {
      await ensureBusinessColumn(db, tableName);
    }
    await backfillSingleBusinessRows(db);
    tenantSchemaEnsured = true;
  };

  if (force) {
    await run();
    return;
  }

  tenantSchemaPromise = run();
  await tenantSchemaPromise;
}

export function requireBusinessId(locals: App.Locals) {
  const businessId = String(locals.businessId ?? '').trim();
  if (!businessId) {
    throw new Error('No active business was found for this account.');
  }
  return businessId;
}
