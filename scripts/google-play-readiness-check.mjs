import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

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

expect('capacitor.config.json', 'Capacitor Android source configuration includes the expected app and transport settings', (source) => {
  const config = JSON.parse(source);
  return config.appId === 'com.nexusnorthsystems.crimini' &&
    config.appName === 'Crimini' &&
    config.webDir === 'mobile-dist' &&
    !config.server?.url &&
    config.server?.androidScheme === 'https' &&
    config.server?.cleartext === false &&
    config.android?.webContentsDebuggingEnabled === false &&
    config.android?.allowMixedContent === false &&
    config.plugins?.CapacitorCookies?.enabled === true &&
    config.plugins?.CapacitorHttp?.enabled === true;
});

expect('android/app/build.gradle', 'Android package namespace versioning and Play Billing are configured', (source) =>
  source.includes('namespace = "com.nexusnorthsystems.crimini"') &&
  source.includes('applicationId "com.nexusnorthsystems.crimini"') &&
  /versionCode\s+\d+/.test(source) &&
  /versionName\s+"[^"]+"/.test(source) &&
  source.includes('com.android.billingclient:billing')
);

expect('android/variables.gradle', 'Android SDK source targets the current Play minimum API 36', (source) => {
  const min = [...source.matchAll(/^[\t ]*minSdkVersion[\t ]*=[\t ]*(\d+)[\t ]*\r?$/gm)];
  const compile = [...source.matchAll(/^[\t ]*compileSdkVersion[\t ]*=[\t ]*(\d+)[\t ]*\r?$/gm)];
  const target = [...source.matchAll(/^[\t ]*targetSdkVersion[\t ]*=[\t ]*(\d+)[\t ]*\r?$/gm)];
  return min.length === 1 && compile.length === 1 && target.length === 1 &&
    Number(min[0][1]) === 24 && Number(target[0][1]) >= 36 &&
    Number(compile[0][1]) >= Number(target[0][1]);
});

expect('android/app/src/main/AndroidManifest.xml', 'Android manifest source includes selected transport and backup restrictions', (source) =>
  source.includes('android:usesCleartextTraffic="false"') &&
  source.includes('android:allowBackup="false"') &&
  source.includes('android:fullBackupContent="false"') &&
  source.includes('android.permission.INTERNET') &&
  !source.includes('android.permission.CAMERA') &&
  !source.includes('android.permission.READ_EXTERNAL_STORAGE') &&
  !source.includes('android.permission.WRITE_EXTERNAL_STORAGE')
);

expect('android/app/src/main/res/values/strings.xml', 'Android app labels are final Crimini labels', (source) =>
  source.includes('<string name="app_name">Crimini</string>') &&
  source.includes('<string name="title_activity_main">Crimini</string>') &&
  source.includes('<string name="package_name">com.nexusnorthsystems.crimini</string>')
);

expectExists('src/routes/privacy/+page.svelte', 'privacy policy URL route exists');
expectExists('src/routes/support/+page.svelte', 'support URL route exists');
expectExists('src/routes/account-deletion/+page.svelte', 'account deletion URL route exists');

expect('src/routes/privacy/+page.svelte', 'Privacy page source includes account employee billing and device sections', (source) =>
  source.includes('Employee and onboarding data') &&
  source.includes('Billing data') &&
  source.includes('Device and technical data') &&
  source.includes('We do not sell personal data') &&
  source.includes('Account Deletion')
);

expect('src/routes/account-deletion/+page.svelte', 'Google Play deletion page includes a request form and retention wording', (source) =>
  source.includes('method="POST"') &&
  source.includes('My user account') &&
  source.includes('What May Be Retained') &&
  source.includes('Deleting an account does not automatically cancel')
);

expect('src/routes/+layout.svelte', 'public footer links Play review URLs', (source) =>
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

expect('src/lib/server/storeVerification.ts', 'Google Play verification source includes expected provider integration', (source) =>
  source.includes('GOOGLE_PLAY_PACKAGE_NAME') &&
  source.includes('GOOGLE_PLAY_SERVICE_ACCOUNT_JSON') &&
  source.includes('androidpublisher.googleapis.com/androidpublisher/v3/applications') &&
  source.includes('purchases/subscriptionsv2/tokens') &&
  source.includes(':acknowledge')
);

expect('src/routes/api/billing/google-play-notifications/+server.ts', 'Google Play notification source includes token and processing checks', (source) =>
  source.includes('BILLING_WEBHOOK_TOKEN') &&
  source.includes('constantTimeTokenEqual') &&
  source.includes('subscriptionNotification') &&
  source.includes('purchaseToken') &&
  source.includes('verifyStorePurchase') &&
  source.includes('updateStoreEntitlementLifecycle') &&
  source.includes('refreshBusinessBillingState')
);

expect('migrations/0059_store_entitlements.sql', 'Google Play plan product identifiers are present in the native catalog', (source) =>
  source.includes("('google_play:crimini.plan.small.monthly', 'google_play', 'crimini.plan.small.monthly'") &&
  source.includes("('google_play:crimini.plan.medium.monthly', 'google_play', 'crimini.plan.medium.monthly'") &&
  source.includes("('google_play:crimini.plan.large.monthly', 'google_play', 'crimini.plan.large.monthly'")
);

const failed = checks.filter((check) => !check.ok);
for (const check of checks) {
  console.log(`${check.ok ? 'PASS' : 'FAIL'} ${check.label}`);
  if (!check.ok) console.log(`  ${check.detail}`);
}

if (failed.length) {
  console.error(`\nGoogle Play readiness check failed: ${failed.length} issue(s).`);
  process.exit(1);
}

console.log('\nGoogle Play source checks passed. A signed bundle, store configuration and real provider flows still require validation.');
