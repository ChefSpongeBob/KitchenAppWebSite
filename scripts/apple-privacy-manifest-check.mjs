import { createRequire } from 'node:module';

// Capacitor CLI already includes the plist parser; this source check adds no runtime dependency.
const projectRequire = createRequire(import.meta.url);
const capacitorRequire = createRequire(projectRequire.resolve('@capacitor/cli/package.json'));
const plist = capacitorRequire('plist');

const applePurposes = new Set([
  'NSPrivacyCollectedDataTypePurposeThirdPartyAdvertising',
  'NSPrivacyCollectedDataTypePurposeDeveloperAdvertising',
  'NSPrivacyCollectedDataTypePurposeAnalytics',
  'NSPrivacyCollectedDataTypePurposeProductPersonalization',
  'NSPrivacyCollectedDataTypePurposeAppFunctionality',
  'NSPrivacyCollectedDataTypePurposeOther'
]);

function collectedData(source) {
  try {
    const manifest = plist.parse(source);
    return Array.isArray(manifest?.NSPrivacyCollectedDataTypes) ? manifest.NSPrivacyCollectedDataTypes : null;
  } catch {
    return null;
  }
}

export function hasValidCollectedDataPurposes(source) {
  const entries = collectedData(source);
  return Boolean(entries?.length && entries.every((entry) =>
    entry && typeof entry.NSPrivacyCollectedDataType === 'string' &&
    typeof entry.NSPrivacyCollectedDataTypeLinked === 'boolean' &&
    typeof entry.NSPrivacyCollectedDataTypeTracking === 'boolean' &&
    Array.isArray(entry.NSPrivacyCollectedDataTypePurposes) &&
    entry.NSPrivacyCollectedDataTypePurposes.length > 0 &&
    entry.NSPrivacyCollectedDataTypePurposes.every((purpose) => applePurposes.has(purpose))
  ));
}

export function hasLinkedCustomerSupportDeclaration(source) {
  const entries = collectedData(source);
  const support = entries?.filter((entry) => entry?.NSPrivacyCollectedDataType === 'NSPrivacyCollectedDataTypeCustomerSupport');
  return Boolean(support?.length === 1 && support[0].NSPrivacyCollectedDataTypeLinked === true &&
    support[0].NSPrivacyCollectedDataTypeTracking === false &&
    Array.isArray(support[0].NSPrivacyCollectedDataTypePurposes) &&
    support[0].NSPrivacyCollectedDataTypePurposes.includes('NSPrivacyCollectedDataTypePurposeAppFunctionality'));
}
