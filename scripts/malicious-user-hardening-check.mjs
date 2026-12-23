import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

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

function walkFiles(root, predicate, results = []) {
  if (!existsSync(root)) return results;
  for (const entry of readdirSync(root)) {
    const path = join(root, entry);
    const stats = statSync(path);
    if (stats.isDirectory()) {
      walkFiles(path, predicate, results);
    } else if (predicate(path)) {
      results.push(path.replaceAll('\\', '/'));
    }
  }
  return results;
}

function dynamicPrepareFindings(root) {
  const findings = [];
  const files = walkFiles(root, (path) => /\.(ts|js|svelte)$/.test(path));
  const prepareTemplate = /\.prepare\(\s*`([\s\S]*?)`/g;
  for (const file of files) {
    const source = read(file);
    let match;
    while ((match = prepareTemplate.exec(source))) {
      const sql = match[1];
      if (sql.includes('${')) findings.push({ file, sql });
    }
  }
  return findings;
}

function sourcePatternFindings(root, patterns) {
  const findings = [];
  const files = walkFiles(root, (path) => /\.(ts|js|svelte|html)$/.test(path));
  for (const file of files) {
    const source = read(file);
    for (const pattern of patterns) {
      if (pattern.regex.test(source)) findings.push({ file, label: pattern.label });
    }
  }
  return findings;
}

function isAllowedRouteDynamicSql(finding) {
  if (finding.file === 'src/routes/settings/+page.server.ts') {
    return (
      finding.sql.includes('SELECT id, ${displayNameExpr}, ${emailExpr}') ||
      finding.sql.includes('UPDATE users SET ${nameColumn}') ||
      finding.sql.includes("UPDATE users SET ${assignments.join(', ')}")
    );
  }
  if (finding.file === 'src/routes/login/+page.server.ts') {
    return finding.sql.includes("password_hash${hasIsActive ? ', is_active' : ''}${hasRole ? ', role' : ''}");
  }
  if (finding.file === 'src/routes/admin/+page.server.ts') {
    return finding.sql.includes("${hasIsActive ? 'AND COALESCE(u.is_active, 1) = 1' : ''}");
  }
  if (finding.file === 'src/routes/docs/+page.server.ts') {
    return finding.sql.includes('IN (${placeholders})');
  }
  return false;
}

expect('src/hooks.server.ts', 'state-changing cookie requests are same-origin guarded', (source) =>
  source.includes('isTrustedStateChangingRequest') &&
  source.includes('cross_site_state_change_rejected') &&
  source.includes('origin === requestUrl.origin') &&
  source.includes("fetchSite === 'same-origin'") &&
  source.includes('!isPublicApiRoute && !isTrustedStateChangingRequest(event.request, event.url)')
);

expect('src/hooks.server.ts', 'private route guard enforces tenant capabilities and feature gates', (source) =>
  source.includes('resolveBusinessCapabilityForPath(pathname)') &&
  source.includes('hasBusinessCapability(') &&
  source.includes('resolveFeatureKeyForUrl(event.url)') &&
  source.includes('canRoleAccessFeature(') &&
  source.includes('tenant_access_denied')
);

expect('src/lib/features/appFeatures.ts', 'feature gates cover direct whiteboard and temperature reads', (source) =>
  source.includes("pathname === '/api/whiteboard'") &&
  source.includes("pathname === '/api/temps'")
);

expect('src/lib/auth/routeCapabilities.ts', 'privileged route capability map covers billing admin reports vendors and devices', (source) =>
  source.includes("{ prefix: '/billing', capability: 'manage_billing' }") &&
  source.includes("{ prefix: '/admin/users', capability: 'view_people' }") &&
  source.includes("{ prefix: '/admin/onboarding', capability: 'review_onboarding' }") &&
  source.includes("{ prefix: '/admin/sensors', capability: 'manage_devices' }") &&
  source.includes("{ prefix: '/reports', capability: 'view_reports' }") &&
  source.includes("{ prefix: '/vendors', capability: 'view_vendors' }")
);

expect('src/routes/login/+page.server.ts', 'login abuse is rate limited by IP and email', (source) =>
  source.includes("action: 'login_ip'") &&
  source.includes("action: 'login_email'") &&
  source.includes("action: 'login_failed_bad_password'") &&
  source.includes('commitPasswordSignIn') && read('src/lib/server/authLifecycle.ts').includes("action: 'login_success'")
);

expect('src/lib/server/turnstile.ts', 'Turnstile validation is server-side and fail-closed when configured', (source) =>
  source.includes('challenges.cloudflare.com/turnstile/v0/siteverify') &&
  source.includes('cf-turnstile-response') &&
  source.includes('TURNSTILE_SECRET_KEY') &&
  source.includes('TURNSTILE_SITE_KEY') &&
  source.includes('ok: false')
);

expect('src/routes/login/+page.server.ts', 'login validates Turnstile before account lookup and session creation', (source) => {
  const turnstileIndex = source.indexOf('validateTurnstileSubmission');
  const accountLookupIndex = source.indexOf('SELECT id, email, display_name, password_hash');
  const sessionCreateIndex = source.indexOf('await commitPasswordSignIn');
  return (
    turnstileIndex !== -1 &&
    accountLookupIndex !== -1 &&
    sessionCreateIndex !== -1 &&
    turnstileIndex < accountLookupIndex &&
    turnstileIndex < sessionCreateIndex &&
    source.includes("action: 'login_turnstile_failed'")
  );
});

expect('src/routes/register/+page.server.ts', 'signup abuse is rate limited before creating accounts', (source) => {
	const rateLimitIndex = source.indexOf("action: 'signup_ip'");
	const createUserIndex = source.indexOf('const userId = crypto.randomUUID()');
  return (
    rateLimitIndex !== -1 &&
    createUserIndex !== -1 &&
    rateLimitIndex < createUserIndex &&
    source.includes("action: 'signup_email'")
	);
});

expect('src/routes/register/+page.server.ts', 'public owner signup is closed unless explicitly enabled or allowlisted', (source) =>
  source.includes('PUBLIC_SIGNUP_ENABLED') &&
  source.includes('OWNER_SIGNUP_ALLOWLIST') &&
  source.includes('isPublicSignupEnabled(locals.env)') &&
  source.includes('isOwnerSignupAllowlisted(locals.env, email)') &&
  source.includes('Public signup is not available right now.')
);

expect('src/routes/register/+page.server.ts', 'new business signup starts pending payment unless activated by store billing', (source) =>
  source.includes("const purchaseModeRaw = String(formData.get('purchase_mode') || 'buy_now')") &&
  source.includes('Trial signup is not available right now') &&
  read('src/lib/server/registration.ts').includes("?, 'pending_payment',") &&
  read('src/lib/server/registration.ts').includes("statusOverride: 'pending_payment'") &&
  source.includes('db.batch(plan.statements)') &&
  !source.includes("VALUES (?, ?, ?, ?, 'active'") &&
  !source.includes("const initialBusinessStatus = purchaseMode === 'buy_now' ? 'pending_payment' : 'trialing'")
);

expect('src/hooks.server.ts', 'inactive tenants are blocked from operational pages and APIs', (source) =>
  source.includes("pathname === '/api/billing/products'") &&
  source.includes("pathname === '/api/billing/status'") &&
  source.includes("pathname === '/api/billing/native-purchase'") &&
  source.includes("pathname === '/workspace/switch'") &&
  source.includes('if (!isAccessRecoveryRoute)') &&
  source.includes("if (pathname.startsWith('/api/'))") &&
  source.includes("status: 402") &&
  source.includes('Active workspace subscription required.')
);

expect('src/hooks.server.ts', 'inactive staff receive a read-only billing summary without a redirect loop', (source) =>
  source.includes('allowInactiveBillingSummary') &&
  source.includes('!allowInactiveBillingSummary') &&
  source.includes('!isAccessRecoveryRoute')
);

expect('src/lib/server/trial.ts', 'production trial records do not grant operational access', (source) =>
  source.includes('allowApp: dev') &&
  source.includes("denialReason: dev ? null : 'paid_activation_required'") &&
  source.includes("status === 'pending_payment'") &&
  source.includes("? 'pending_payment'")
);

expect('src/lib/server/admin.ts', 'employee invites require explicit onboarding permission', (source) =>
  source.includes('function canManageEmployeeOnboarding') &&
  source.includes("'manage_onboarding'") &&
  source.includes("return fail(403, { error: 'Employee onboarding access required.' })")
);

for (const path of [
  'src/routes/api/billing/products/+server.ts',
  'src/routes/api/billing/status/+server.ts'
]) {
  expect(path, 'billing recovery APIs require explicit billing permission', (source) =>
    source.includes("'manage_billing'") &&
    source.includes("return json({ ok: false, error: 'Billing access required.' }, { status: 403 })")
  );
}

expect('src/lib/server/trial.ts', 'free-trial reuse is blocked by identity claims and denials', (source) =>
  source.includes('trial_identity_claims') &&
  source.includes('FROM trial_denials') &&
  source.includes("reason: 'email_reuse'") &&
  source.includes("reason: 'device_reuse'") &&
  source.includes("reason: 'business_ip_reuse'")
);

expect('src/routes/billing/+page.server.ts', 'production billing cannot self-activate without store confirmation', (source) =>
  source.includes('if (!dev)') &&
  source.includes("event: 'billing_conversion_queued'") &&
  source.includes("status: 'queued'") &&
  source.includes("source: 'store_billing'") &&
  source.includes("source: 'local_dev'")
);

expect('src/routes/api/billing/native-purchase/+server.ts', 'native purchase requires billing permission and store verification before activation', (source) =>
  source.includes('canManageBilling(locals.businessRole') &&
  source.includes('readStoreProduct(locals.DB, store, productId)') &&
  source.includes('verifyStorePurchase(env') &&
    source.includes('verification.verified &&') &&
    source.includes("verification.status === 'active' || verification.status === 'grace_period'") &&
  source.includes('activateVerifiedStoreEntitlement') &&
  source.includes('applyVerifiedEntitlementsToBusiness') &&
  !source.includes('convertBusinessToPaid(')
);

expect('src/lib/server/storeBilling.ts', 'verified entitlements are the only production activation path', (source) =>
  source.includes('export async function activateVerifiedStoreEntitlement') &&
  source.includes('export async function applyVerifiedEntitlementsToBusiness') &&
  source.includes("status = 'active'") &&
  source.includes("entitlement.status === 'active' || entitlement.status === 'grace_period'")
);

expect('src/routes/api/billing/app-store-notifications/+server.ts', 'app store webhook uses exact shared-secret token check', (source) =>
  source.includes('BILLING_WEBHOOK_TOKEN') &&
  source.includes('bearerTokenFromRequest') &&
  source.includes('constantTimeTokenEqual') &&
  source.includes("return json({ ok: false, error: 'Unauthorized.' }, { status: 401 })")
);

expect('src/routes/api/billing/google-play-notifications/+server.ts', 'google play webhook uses exact shared-secret token check', (source) =>
  source.includes('BILLING_WEBHOOK_TOKEN') &&
  source.includes('bearerTokenFromRequest') &&
  source.includes('constantTimeTokenEqual') &&
  source.includes("return json({ ok: false, error: 'Unauthorized.' }, { status: 401 })")
);

expect('src/routes/api/temps/+server.ts', 'temperature ingest is device-authenticated and capped', (source) =>
  source.includes("authenticateIoTDevice(db, request, 'sensor_gateway')") &&
  source.includes('MAX_TEMP_BATCH_SIZE') &&
  source.includes('Too many readings supplied.')
);

expect('src/lib/server/admin.ts', 'document uploads are allowlisted and exclude svg/executable formats', (source) =>
  source.includes('isAllowedDocumentUpload') &&
  !source.includes('image/svg+xml') &&
  source.includes('application/pdf') &&
  source.includes('image/jpeg') &&
  source.includes('image/png')
);

expect('src/routes/admin/app-editor/+page.server.ts', 'brand logo upload is jpg-only and size capped', (source) =>
  source.includes('isAllowedLogoUpload') &&
  source.includes('upload.size > 5 * 1024 * 1024') &&
  source.includes('image/jpeg') &&
  !source.includes('image/svg+xml')
);

expect('src/routes/settings/+page.server.ts', 'settings dynamic user updates use schema-derived allowlisted columns only', (source) =>
  source.includes('const displayNameExpr = userColumns.has') &&
  source.includes('const emailExpr = userColumns.has') &&
  source.includes('const nameColumn = userColumns.has') &&
  source.includes("'display_name'") &&
  source.includes("'username'") &&
  source.includes('const assignments: string[] = []') &&
  source.includes("assignments.push('email = ?')") &&
  source.includes("if (userColumns.has('email_verified_at'))") &&
  source.includes("assignments.push('email_verified_at = CASE WHEN lower(trim(email)) = ? THEN email_verified_at ELSE NULL END')") &&
  source.includes("assignments.push('email_normalized = ?')") &&
  source.includes("assignments.push('updated_at = ?')")
);

expect('src/lib/server/inputSanitizer.ts', 'stored plain-text input strips control and spoofing characters before persistence', (source) =>
  source.includes('normalizePlainTextInput') &&
  source.includes('BIDI_CONTROL_CHARACTERS') &&
  source.includes('CONTROL_CHARACTERS_EXCEPT') &&
  source.includes("normalize('NFC')")
);

expect('src/routes/api/whiteboard/+server.ts', 'whiteboard stored ideas use plain-text normalization', (source) =>
  source.includes("normalizePlainTextInput(String(payload.content ?? ''), { maxLength: 240 })")
);

expect('src/lib/server/admin.ts', 'admin creator stored text uses shared plain-text normalization helpers', (source) =>
  source.includes("import { normalizeFormText, normalizePlainTextInput } from '#lib/server/inputSanitizer.ts'") &&
  source.includes('function formMultilineString') &&
  source.includes("normalizeFormText(f, 'ingredients'") &&
  source.includes("formMultilineString(formData, 'content', 2000)")
);

expect('src/lib/server/admin.ts', 'manager dashboard announcement editor stores normalized multiline text', (source) =>
  source.includes('export async function saveAnnouncement') &&
  source.includes("formMultilineString(formData, 'content', 2000)")
);

expect('src/routes/tools/waste/+page.server.ts', 'waste tracker stores normalized plain text', (source) =>
  source.includes("normalizeFormText(form, key, { maxLength })")
);

expect('src/lib/server/vendors.ts', 'vendor editor stores normalized plain text and validates website protocols', (source) =>
  source.includes("normalizeFormText(formData, key, { maxLength })") &&
  source.includes("parsed.protocol !== 'http:' && parsed.protocol !== 'https:'")
);

const dangerousHtmlSinks = sourcePatternFindings('src', [
  { label: 'raw Svelte HTML rendering', regex: /\{@html\b/ },
  { label: 'direct innerHTML assignment', regex: /\.innerHTML\s*=/ },
  { label: 'direct outerHTML assignment', regex: /\.outerHTML\s*=/ },
  { label: 'insertAdjacentHTML usage', regex: /\.insertAdjacentHTML\s*\(/ },
  { label: 'javascript URL literal', regex: /javascript:/i },
  { label: 'eval execution', regex: /\beval\s*\(/ },
  { label: 'Function constructor execution', regex: /\bnew\s+Function\s*\(/ }
]);
checks.push({
  ok: dangerousHtmlSinks.length === 0,
  label: 'app source has no raw HTML sinks or eval-style script execution',
  detail: dangerousHtmlSinks.map((finding) => `${finding.file} (${finding.label})`).join(', ') || 'src'
});

const unexpectedRouteSql = dynamicPrepareFindings('src/routes').filter(
  (finding) => !isAllowedRouteDynamicSql(finding)
);
checks.push({
  ok: unexpectedRouteSql.length === 0,
  label: 'route SQL does not interpolate request-controlled query fragments',
  detail: unexpectedRouteSql.map((finding) => finding.file).join(', ') || 'src/routes'
});

const failed = checks.filter((check) => !check.ok);
for (const check of checks) {
  console.log(`${check.ok ? 'PASS' : 'FAIL'} ${check.label}`);
  if (!check.ok) console.log(`  ${check.detail}`);
}

if (failed.length) process.exit(1);
