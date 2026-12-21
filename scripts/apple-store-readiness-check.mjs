import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { hasExactRequiredReasonApiDeclarations, hasLinkedAppFunctionalityDeclaration, hasLinkedCustomerSupportDeclaration, hasValidCollectedDataPurposes } from './apple-privacy-manifest-check.mjs';

const root = process.cwd();
const checks = [];

function read(path) {
  const fullPath = resolve(root, path);
  return existsSync(fullPath) ? readFileSync(fullPath, 'utf8') : '';
}

function expect(path, label, predicate) {
  const source = read(path);
  checks.push({ ok: Boolean(source && predicate(source)), label, detail: path });
}

function expectExists(path, label) {
  checks.push({ ok: existsSync(resolve(root, path)), label, detail: path });
}

expect('capacitor.config.json', 'Capacitor iOS source configuration includes the expected app and transport settings', (source) => {
  const config = JSON.parse(source);
  return config.appId === 'com.nexusnorthsystems.crimini' &&
    config.appName === 'Crimini' &&
    config.webDir === 'mobile-dist' &&
    !config.server?.url &&
    config.server?.iosScheme === 'capacitor' &&
    config.server?.cleartext === false &&
    config.plugins?.CapacitorCookies?.enabled === true &&
    config.plugins?.CapacitorHttp?.enabled === true;
});

expect('ios/App/App.xcodeproj/project.pbxproj', 'iOS bundle id and versions are set', (source) =>
  source.includes('PRODUCT_BUNDLE_IDENTIFIER = com.nexusnorthsystems.crimini;') &&
  /MARKETING_VERSION\s*=\s*[^;]+;/.test(source) &&
  /CURRENT_PROJECT_VERSION\s*=\s*[^;]+;/.test(source)
);

expect('ios/App/App/Info.plist', 'iOS display name is Crimini', (source) =>
  source.includes('<key>CFBundleDisplayName</key>') &&
  source.includes('<string>Crimini</string>')
);

expectExists('src/routes/privacy/+page.svelte', 'privacy policy URL route exists');
expectExists('src/routes/support/+page.svelte', 'support URL route exists');
expectExists('src/routes/account-deletion/+page.svelte', 'account deletion URL route exists');
expectExists('ios/App/App/PrivacyInfo.xcprivacy', 'iOS privacy manifest exists');

expect('ios/App/App.xcodeproj/project.pbxproj', 'iOS privacy manifest is bundled in app resources', (source) =>
  source.includes('PrivacyInfo.xcprivacy in Resources')
);

expect('ios/App/App/PrivacyInfo.xcprivacy', 'iOS privacy manifest source includes a no-tracking declaration and selected data categories', (source) => {
  const declarations = [...source.matchAll(/<key>\s*NSPrivacyTracking\s*<\/key>\s*<(true|false)\s*\/>/g)];
  return declarations.length === 1 && declarations[0][1] === 'false' &&
    source.includes('NSPrivacyCollectedDataTypes') &&
    source.includes('NSPrivacyCollectedDataTypeEmailAddress') &&
    source.includes('NSPrivacyCollectedDataTypeSensitiveInfo') &&
    source.includes('NSPrivacyCollectedDataTypeOtherFinancialInfo') &&
    source.includes('NSPrivacyCollectedDataTypeDeviceID') &&
    source.includes('NSPrivacyCollectedDataTypePurposeAppFunctionality');
});

expect('ios/App/App/PrivacyInfo.xcprivacy', 'iOS collected-data purposes use Apple-listed values', hasValidCollectedDataPurposes);
expect('ios/App/App/PrivacyInfo.xcprivacy', 'iOS declares linked customer-support request data', hasLinkedCustomerSupportDeclaration);
expect('ios/App/App/PrivacyInfo.xcprivacy', 'iOS required-reason API declaration matches the verified file-cache use', (source) =>
  hasExactRequiredReasonApiDeclarations(source, [{
    type: 'NSPrivacyAccessedAPICategoryFileTimestamp',
    reasons: ['C617.1']
  }]));
for (const [dataType, label] of [
  ['NSPrivacyCollectedDataTypePhotosorVideos', 'uploaded images and document photos'],
  ['NSPrivacyCollectedDataTypeOtherDataTypes', 'additional employment and profile fields'],
  ['NSPrivacyCollectedDataTypePaymentInfo', 'direct-deposit account references']
]) {
  expect('ios/App/App/PrivacyInfo.xcprivacy', `iOS declares linked ${label} for app functionality`, (source) =>
    hasLinkedAppFunctionalityDeclaration(source, dataType));
}

expect('src/routes/+layout.svelte', 'public footer links Apple review URLs', (source) =>
  source.includes('href="/support"') &&
  source.includes('href="/privacy"') &&
  source.includes('href="/account-deletion"')
);

expect('src/routes/billing/+page.svelte', 'billing page shows subscription purchase restore and management paths', (source) =>
  source.includes('CriminiBilling.purchase') &&
  source.includes('CriminiBilling.restorePurchases') &&
  source.includes('Manage Subscription') &&
  source.includes('Renews monthly until canceled.') &&
  source.includes('Restore is available for existing App Store or Google Play purchases.') &&
  source.includes('href="/privacy"') &&
  source.includes('href="/support"') &&
  source.includes('href="/account-deletion"')
);

expect('migrations/0059_store_entitlements.sql', 'App Store plan product identifiers are present in the native catalog', (source) =>
  source.includes("('app_store:crimini.plan.small.monthly', 'app_store', 'crimini.plan.small.monthly'") &&
  source.includes("('app_store:crimini.plan.medium.monthly', 'app_store', 'crimini.plan.medium.monthly'") &&
  source.includes("('app_store:crimini.plan.large.monthly', 'app_store', 'crimini.plan.large.monthly'")
);

const failed = checks.filter((check) => !check.ok);
for (const check of checks) {
  console.log(`${check.ok ? 'PASS' : 'FAIL'} ${check.label}`);
  if (!check.ok) console.log(`  ${check.detail}`);
}

if (failed.length) {
  console.error(`\nApple Store readiness check failed: ${failed.length} issue(s).`);
  process.exit(1);
}

console.log('\nApple Store source checks passed. A signed archive, store disclosures and real provider flows still require validation.');
