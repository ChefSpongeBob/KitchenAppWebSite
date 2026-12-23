import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createTestD1 } from './helpers/test-d1.mjs';

const root = process.cwd();

function read(relativePath) {
  return readFileSync(resolve(root, relativePath), 'utf8');
}

function extractQuotedArray(source, name) {
  const match = source.match(new RegExp('const\\s+' + name + '\\s*=\\s*\\[([\\s\\S]*?)\\];'));
  if (!match) throw new Error('Could not find ' + name + '.');
  return [...match[1].matchAll(/'([^']+)'/g)].map((item) => item[1]);
}

function hasColumn(columns, column) {
  return columns.has(column);
}

function pushCheck(checks, label, ok, detail = '') {
  checks.push({ label, ok: Boolean(ok), detail });
}

const schema = createTestD1();
const tableNames = schema.sqlite
  .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
  .all()
  .map((row) => row.name);
const catalog = new Map();
for (const table of tableNames) {
  const quotedTable = table.replaceAll('"', '""');
  const columns = schema.sqlite.prepare('PRAGMA table_info("' + quotedTable + '")').all().map((row) => row.name);
  catalog.set(table, new Set(columns));
}

const tenantSource = read('src/lib/server/tenant.ts');
const adminSource = read('src/lib/server/admin.ts');
const registerSource = read('src/routes/register/+page.server.ts');
const registrationPlanSource = read('src/lib/server/registration.ts');
const packageJson = read('package.json');
const schemaSnapshot = read('scripts/fixtures/current-schema.sql');
const fixtureHelper = read('scripts/helpers/test-d1.mjs');

const snapshotMatch = schemaSnapshot.match(/Through migration (\d+)/);
const snapshotVersion = snapshotMatch ? Number(snapshotMatch[1]) : NaN;
const allMigrations = readdirSync(resolve(root, 'migrations'))
  .filter((name) => /^\d{4}_.+\.sql$/.test(name))
  .sort((a, b) => a.localeCompare(b));
const expectedFixtureMigrations = allMigrations.filter((name) => Number(name.slice(0, 4)) > snapshotVersion);
const referencedFixtureMigrations = [...fixtureHelper.matchAll(/readFileSync\(['"]migrations\/([^'"]+\.sql)['"]/g)]
  .map((match) => match[1])
  .filter((name) => Number(name.slice(0, 4)) > snapshotVersion);
const missingFixtureMigrations = expectedFixtureMigrations.filter((name) => !referencedFixtureMigrations.includes(name));
const unexpectedFixtureMigrations = referencedFixtureMigrations.filter((name) => !expectedFixtureMigrations.includes(name));

const allTables = [...catalog.keys()].sort();
const tenantTables = new Set(extractQuotedArray(tenantSource, 'TENANT_TABLES'));

const alternateTenantColumns = new Map([
  ['account_deletion_requests', 'requester_business_id'],
  ['iot_device_inventory', 'claimed_business_id']
]);

const approvedGlobalTables = new Map([
  ['privacy_record_holds', 'platform-owner-only legal/retention holds with explicit user OR restaurant scope; never tenant-backfilled'],
  ['platform_staff_members', 'explicit platform authority independent of tenant roles'],
  ['platform_staff_step_up', 'session-bound platform password and email verification; no tenant credentials or HR data'],
  ['platform_staff_email_challenges', 'short-lived session-bound staff email verification; no restaurant access or HR data'],
  ['platform_staff_audit', 'platform-only maintenance audit; optional target business, never tenant-owned'],
  ['platform_diagnostic_issues', 'platform-only grouped diagnostics; verified business context, no customer content'],
  ['platform_request_metrics', 'platform-only hourly request aggregates; separate global and business scopes'],
  ['iot_device_reservations', 'platform equipment reservations checked against the authenticated tenant at claim time'],
  ['app_feature_flags', 'global app feature definitions used to seed business feature rows'],
  ['businesses', 'root tenant registry'],
  ['d1_migrations', 'Cloudflare D1 migration bookkeeping'],
  ['devices', 'user/session device registry resolved through authenticated user membership'],
  ['iot_ingest_guard', 'global ingest replay/rate guard keyed by device/auth material'],
  ['password_resets', 'global account recovery token table'],
  ['security_rate_limits', 'global abuse and rate-limit guard'],
  ['sessions', 'global auth session table resolved into active business context'],
  ['store_products', 'global app-store product catalog'],
  ['store_webhook_events', 'global raw billing webhook intake before entitlement reconciliation'],
  ['trial_denials', 'global anti-abuse trial denial registry'],
  ['user_invites', 'legacy user invite table; active restaurant onboarding uses business_invites'],
  ['user_preferences', 'global per-user settings and tour completion state'],
  ['communication_consent_events', 'global per-user communication consent history with optional business context'],
  ['users', 'global identity table; tenant authority lives in business_users']
]);

const checks = [];
const tenantWithBusinessId = [];
const unclassified = [];

for (const table of allTables) {
  const columns = catalog.get(table) ?? new Set();
  const hasBusinessId = hasColumn(columns, 'business_id');
  const alternateColumn = alternateTenantColumns.get(table);
  const isTenantTable = tenantTables.has(table);
  const isApprovedGlobal = approvedGlobalTables.has(table);

  if (hasBusinessId) tenantWithBusinessId.push(table);

  if (isTenantTable) {
    pushCheck(checks, table + ' is tenant-scoped with business_id', hasBusinessId, table + ' is in TENANT_TABLES but the migrated schema does not show business_id.');
    continue;
  }

  if (alternateColumn) {
    pushCheck(
      checks,
      table + ' has approved alternate tenant column ' + alternateColumn,
      hasColumn(columns, alternateColumn),
      table + ' is alternate-scoped but the migrated schema does not show ' + alternateColumn + '.'
    );
    continue;
  }

  if (isApprovedGlobal) {
    pushCheck(checks, table + ' is approved global/system table', true, approvedGlobalTables.get(table));
    continue;
  }

  unclassified.push(table);
}

const tenantMissingFromSource = tenantWithBusinessId.filter((table) => !tenantTables.has(table) && !approvedGlobalTables.has(table));
pushCheck(
  checks,
  'every business_id table has explicit tenant or platform classification',
  tenantMissingFromSource.length === 0,
  tenantMissingFromSource.join(', ')
);

const tenantMissingFromSchema = [...tenantTables].filter((table) => !catalog.has(table));
pushCheck(
  checks,
  'every TENANT_TABLES entry exists in the migrated schema fixture',
  tenantMissingFromSchema.length === 0,
  tenantMissingFromSchema.join(', ')
);

pushCheck(
  checks,
  'the migrated schema fixture applies every migration after its declared snapshot',
  Number.isFinite(snapshotVersion) && missingFixtureMigrations.length === 0 && unexpectedFixtureMigrations.length === 0,
  [
    missingFixtureMigrations.length ? 'missing: ' + missingFixtureMigrations.join(', ') : '',
    unexpectedFixtureMigrations.length ? 'unexpected: ' + unexpectedFixtureMigrations.join(', ') : ''
  ].filter(Boolean).join('; ')
);

pushCheck(
  checks,
  'every schema table has an explicit tenancy classification',
  unclassified.length === 0,
  unclassified.join(', ')
);

pushCheck(
  checks,
  'active admin invite creation uses business_invites',
  adminSource.includes('INSERT INTO business_invites') && adminSource.includes('WHERE business_id = ?'),
  'Admin invite creation/listing must stay business scoped.'
);

pushCheck(
  checks,
  'legacy user_invites is not an active creation path',
  !/INSERT\s+INTO\s+user_invites/i.test(adminSource) && !/INSERT\s+INTO\s+user_invites/i.test(registerSource),
  'Unscoped legacy invitations must not create or attach a restaurant account.'
);

pushCheck(
  checks,
  'registration claims business invites with business/email/expiry guards',
  registerSource.includes('db.batch(plan.statements)') &&
    !registerSource.includes('FROM user_invites') &&
    registrationPlanSource.includes('UPDATE business_invites') &&
    registrationPlanSource.includes('i.business_id = ?') &&
    registrationPlanSource.includes('i.email_normalized = ?') &&
    registrationPlanSource.includes('i.used_at IS NULL') &&
    registrationPlanSource.includes('i.revoked_at IS NULL') &&
    registrationPlanSource.includes('(i.expires_at IS NULL OR i.expires_at >= unixepoch())') &&
    registrationPlanSource.includes("billing.status IN ('paid', 'active')"),
  'Business invite acceptance must be scoped and race-safe.'
);

pushCheck(
  checks,
  'static suite includes DB governance check',
  packageJson.includes('test:db-governance') && packageJson.includes('npm run test:db-governance'),
  'package.json must run the governance check in the static suite.'
);

const failed = checks.filter((check) => !check.ok);
for (const check of checks) {
  console.log((check.ok ? 'PASS ' : 'FAIL ') + check.label);
  if (!check.ok && check.detail) console.log('  ' + check.detail);
}

console.log('\nClassified tables: ' + allTables.length);
console.log('Tenant business_id tables: ' + tenantWithBusinessId.length);
console.log('Alternate tenant-column tables: ' + alternateTenantColumns.size);
console.log('Approved global/system tables: ' + approvedGlobalTables.size);
console.log('Post-snapshot migrations applied by fixture: ' + referencedFixtureMigrations.length);

schema.close();
if (failed.length) process.exit(1);
