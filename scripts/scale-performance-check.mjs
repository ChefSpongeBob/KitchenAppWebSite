import { readFileSync, existsSync } from 'node:fs';

const checks = [];

function read(path) {
  return readFileSync(path, 'utf8');
}

function expect(path, label, predicate) {
  if (!existsSync(path)) {
    checks.push({ ok: false, label, detail: `${path} does not exist.` });
    return;
  }
  const source = read(path);
  checks.push({ ok: Boolean(predicate(source)), label, detail: path });
}

expect('migrations/0053_scale_performance_indexes.sql', 'scale migration covers core tenant indexes', (source) =>
  [
    'idx_todos_business_created',
    'idx_documents_business_slug_active',
    'idx_schedule_shifts_business_week_date',
    'idx_schedule_shifts_business_user_date',
    'idx_temps_business_sensor_ts',
    'idx_employee_onboarding_items_business_file'
  ].every((indexName) => source.includes(indexName))
);

expect('migrations/0060_schedule_resource_indexes.sql', 'schedule resource migration covers business-first indexes', (source) =>
  [
    'idx_schedule_departments_business_active_order',
    'idx_schedule_role_definitions_business_active_department',
    'idx_schedule_preferences_business',
    'idx_user_schedule_departments_business_user',
    'idx_schedule_open_shift_requests_business_open_user',
    'idx_schedule_templates_business_updated',
    'idx_store_purchase_events_business_status_created'
  ].every((indexName) => source.includes(indexName))
);

expect('migrations/0085_schedule_business_scoped_constraints.sql', 'schedule core constraints are business scoped', (source) =>
  [
    'UNIQUE (business_id, name)',
    'UNIQUE (business_id, department, role_name)',
    'PRIMARY KEY (business_id, user_id, department)',
    'PRIMARY KEY (business_id, user_id, weekday)',
    'idx_schedule_departments_business_active_order',
    'idx_schedule_role_definitions_business_active_department',
    'idx_user_schedule_departments_business_user',
    'idx_user_schedule_availability_business_user'
  ].every((token) => source.includes(token))
);

expect('migrations/0061_employee_hr_compliance_foundation.sql', 'employee HR compliance migration covers business-first indexes', (source) =>
  [
    'idx_employee_employment_records_business_status',
    'idx_employee_compliance_requirements_business_active',
    'idx_employee_compliance_documents_business_user',
    'idx_employee_document_access_audit_business_created',
    'idx_employee_role_permissions_business_permission',
    'idx_employee_pos_permissions_business_pos',
    'idx_employee_certifications_business_user'
  ].every((indexName) => source.includes(indexName))
);

expect('migrations/0103_business_positions.sql', 'tenant position lookups use business-first indexes', (source) =>
  [
    'idx_business_positions_business_active',
    'idx_business_position_permissions_business_position',
    'idx_business_users_business_position',
    'idx_business_invites_business_position'
  ].every((indexName) => source.includes(indexName))
);

expect('migrations/0104_schedule_draft_publishing.sql', 'schedule drafts use tenant-first indexes', (source) =>
  [
    'idx_schedule_draft_shifts_business_week_date',
    'idx_schedule_draft_shifts_business_user_date',
    'idx_schedule_draft_week_team_week_sort',
    'idx_schedule_draft_open_shifts_business_week_date'
  ].every((indexName) => source.includes(indexName))
);

expect('src/lib/server/schedules.ts', 'schedule supporting loads avoid full-week overfetch', (source) =>
  source.includes('async function loadScheduleWeekIdentity') &&
  source.includes('const week = await loadScheduleWeekIdentity(db, weekStart, businessId);') &&
  (source.match(/loadScheduleWeek\(db, weekStart/g) ?? []).length === 2
);

expect('migrations/0079_list_activity_lookup_index.sql', 'list activity lookup index supports executor history reports', (source) =>
  source.includes('idx_list_item_activity_lookup') &&
  source.includes('list_item_activity_events(business_id, domain, item_id, occurred_at)')
);

expect('migrations/0080_report_export_indexes.sql', 'report export migration covers business-first export indexes', (source) =>
  [
    'idx_schedule_shift_offers_business_updated',
    'idx_schedule_open_shift_requests_business_updated',
    'idx_user_schedule_time_off_requests_business_updated',
    'idx_temperature_alert_events_business_seen',
    'idx_employee_onboarding_packages_business_updated'
  ].every((indexName) => source.includes(indexName))
);

expect('migrations/0081_billing_webhook_lifecycle_indexes.sql', 'billing webhook lifecycle migration covers lookup indexes', (source) =>
  [
    'idx_business_store_entitlements_original_transaction',
    'idx_business_store_entitlements_latest_transaction',
    'idx_store_webhook_events_processed_created'
  ].every((indexName) => source.includes(indexName))
);

expect('src/lib/server/history.ts', 'list history reports use completed checklist runs and frozen item executors', (source) =>
  source.includes("domain === 'checklists'") &&
  source.includes('FROM checklist_completed_runs r') &&
  source.includes('i.completed_by_name_snapshot') &&
  source.includes('idx_list_item_activity_lookup')
);

expect('migrations/0062_employee_invite_sensitive_vault.sql', 'employee sensitive vault migration covers business-first indexes', (source) =>
  [
    'idx_business_invites_business_context',
    'idx_employee_sensitive_record_vault_business_scope',
    'idx_employee_sensitive_record_vault_retention',
    'idx_employee_sensitive_record_audit_business_created',
    'idx_employee_verification_checks_business_user',
    'idx_employee_verification_checks_business_status'
  ].every((indexName) => source.includes(indexName))
);

expect('migrations/0063_employee_compliance_onboarding_link.sql', 'employee compliance link migration enforces onboarding uniqueness', (source) =>
  source.includes('idx_employee_compliance_documents_onboarding_item')
);

expect('src/lib/server/retention.ts', 'temp retention cleanup is batched', (source) =>
  source.includes('TEMP_CLEANUP_BATCH_SIZE') &&
  source.includes('LIMIT ?') &&
  source.includes('DELETE FROM temps')
);

expect('src/routes/todo/+page.server.ts', 'todo cleanup is batched', (source) =>
  source.includes('TODO_CLEANUP_BATCH_SIZE') &&
  source.includes('ORDER BY completed_at ASC') &&
  source.includes('LIMIT ?')
);

expect('src/lib/server/admin.ts', 'whiteboard cleanup is throttled and batched', (source) =>
  source.includes('WHITEBOARD_CLEANUP_BATCH_SIZE') &&
  source.includes('WHITEBOARD_CLEANUP_INTERVAL_SECONDS') &&
  source.includes('lastWhiteboardCleanupAtByBusiness') &&
  source.includes('LIMIT ?')
);

expect('src/routes/admin/+page.server.ts', 'admin dashboard avoids unused todo analytics queries', (source) =>
  !source.includes("SELECT 'created' AS kind") &&
  !source.includes('todoSeries') &&
  source.includes('const todoActive = todos.filter')
);

expect('src/routes/docs/+page.server.ts', 'document listing avoids full document content payloads', (source) =>
  source.includes('loadAdminDocumentCategories') &&
  source.includes('SELECT id, slug, title, section, category, file_url') &&
  !source.includes('SELECT id, slug, title, section, category, content, file_url')
);

expect('src/lib/server/tenant.ts', 'tenant schema repair is skipped on production request paths', (source) =>
  source.includes("import { dev } from '$app/env'") &&
  source.includes('if (!dev)') &&
  source.includes('verifyTenantSchema')
);

expect('src/lib/server/business.ts', 'business schema repair is skipped on production request paths', (source) =>
  source.includes("import { dev } from '$app/env'") && source.includes('businessSchemaEnsured = true')
);

expect('src/lib/server/schedules.ts', 'schedule schema repair is skipped on production request paths', (source) =>
  source.includes("import { dev } from '$app/env'") && source.includes('scheduleSchemaEnsured = true')
);

expect('src/lib/server/admin.ts', 'admin schema repair helpers are skipped on production request paths', (source) =>
  source.includes("import { dev } from '$app/env'") &&
  source.includes('employeeOnboardingTablesEnsured = true') &&
  !source.includes("'' AS details")
);

expect('src/routes/api/temps/+server.ts', 'temperature API relies on migration-owned indexes', (source) =>
  !source.includes('CREATE INDEX') &&
  !source.includes('ensureTempsIndexes') &&
  source.includes('MAX_TEMP_QUERY_LIMIT = 500')
);

expect('migrations/0017_performance_indexes.sql', 'temperature timestamp index is migration-owned', (source) =>
  source.includes('idx_temps_ts_desc')
);

expect('migrations/0043_temps_sensor_ts_index.sql', 'temperature sensor timestamp index is migration-owned', (source) =>
  source.includes('idx_temps_sensor_ts_desc')
);

expect('src/routes/api/temps/+server.ts', 'temperature API payloads are capped for polling', (source) =>
  source.includes('MAX_TEMP_QUERY_LIMIT = 500') &&
  source.includes('DEFAULT_TEMP_QUERY_LIMIT = 240') &&
  source.includes('Math.min(MAX_TEMP_QUERY_LIMIT')
);

expect('src/routes/app/+page.server.ts', 'homepage loads bounded latest temperatures without graph history', (source) =>
  source.includes('loadLatestTemperatureSnapshots(db, businessId, 25)') &&
  source.includes('.slice(0, 3)') &&
  !source.includes('FROM temps') &&
  !source.includes('tempSeries')
);

expect('src/routes/app/+page.server.ts', 'homepage preview queries run in the initial parallel batch', (source) =>
  source.includes('const topIdeasPromise =') &&
  source.includes('const latestTemperaturesPromise =') &&
  source.includes('topIdeasPromise,') &&
  source.includes('latestTemperaturesPromise')
);

expect('src/lib/client/polling.ts', 'shared polling is visibility aware with backoff and in-flight protection', (source) =>
  source.includes("document.visibilityState === 'visible'") &&
  source.includes('currentIntervalMs = Math.min') &&
  source.includes('inFlight') &&
  source.includes('visibleRefreshThrottleMs')
);

expect('src/routes/app/+page.svelte', 'homepage polling uses the shared visibility-aware helper', (source) =>
  source.includes('startVisiblePolling') &&
  source.includes('intervalMs: 3 * 60 * 1000') &&
  source.includes('maxIntervalMs: 10 * 60 * 1000') &&
  source.includes('jitterMs: 10000') &&
  source.includes('featureAccess.temps || featureAccess.whiteboard')
);

expect('src/routes/temper/+page.svelte', 'temperature page polling uses the shared visibility-aware helper', (source) =>
  source.includes('startVisiblePolling') &&
  source.includes('intervalMs: 2 * 60 * 1000') &&
  source.includes('maxIntervalMs: 10 * 60 * 1000') &&
  source.includes('jitterMs: 8000')
);

expect('src/routes/+page.svelte', 'marketing carousel does not advance while hidden', (source) =>
  source.includes("document.visibilityState !== 'visible'")
);

expect('src/routes/api/documents/media/[...key]/+server.ts', 'ordinary documents stream; direct I-9 integrity reads are bounded', (source) =>
  source.includes('checkedI9Bytes ?? object.body') && source.includes("record_kind === 'direct_i9'") &&
  source.includes('object.size > 15 * 1024 * 1024') && source.includes("crypto.subtle.digest('SHA-256', checkedI9Bytes)")
);

expect('docs/PROJECT_HANDOFF.md', 'scale readiness notes exist', (source) =>
  source.includes('Scale/performance static checks pass') && source.includes('Remaining Launch Work')
);

const failed = checks.filter((check) => !check.ok);
for (const check of checks) {
  console.log(`${check.ok ? 'PASS' : 'FAIL'} ${check.label}`);
  if (!check.ok) console.log(`  ${check.detail}`);
}

if (failed.length) process.exit(1);
