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

const appleCollectedDataTypes = new Set([
  'NSPrivacyCollectedDataTypeName',
  'NSPrivacyCollectedDataTypeEmailAddress',
  'NSPrivacyCollectedDataTypePhoneNumber',
  'NSPrivacyCollectedDataTypePhysicalAddress',
  'NSPrivacyCollectedDataTypeOtherUserContactInfo',
  'NSPrivacyCollectedDataTypeHealth',
  'NSPrivacyCollectedDataTypeFitness',
  'NSPrivacyCollectedDataTypePaymentInfo',
  'NSPrivacyCollectedDataTypeCreditInfo',
  'NSPrivacyCollectedDataTypeOtherFinancialInfo',
  'NSPrivacyCollectedDataTypePreciseLocation',
  'NSPrivacyCollectedDataTypeCoarseLocation',
  'NSPrivacyCollectedDataTypeSensitiveInfo',
  'NSPrivacyCollectedDataTypeContacts',
  'NSPrivacyCollectedDataTypeEmailsOrTextMessages',
  'NSPrivacyCollectedDataTypePhotosorVideos',
  'NSPrivacyCollectedDataTypeAudioData',
  'NSPrivacyCollectedDataTypeGameplayContent',
  'NSPrivacyCollectedDataTypeCustomerSupport',
  'NSPrivacyCollectedDataTypeOtherUserContent',
  'NSPrivacyCollectedDataTypeBrowsingHistory',
  'NSPrivacyCollectedDataTypeSearchHistory',
  'NSPrivacyCollectedDataTypeUserID',
  'NSPrivacyCollectedDataTypeDeviceID',
  'NSPrivacyCollectedDataTypePurchaseHistory',
  'NSPrivacyCollectedDataTypeProductInteraction',
  'NSPrivacyCollectedDataTypeAdvertisingData',
  'NSPrivacyCollectedDataTypeOtherUsageData',
  'NSPrivacyCollectedDataTypeCrashData',
  'NSPrivacyCollectedDataTypePerformanceData',
  'NSPrivacyCollectedDataTypeOtherDiagnosticData',
  'NSPrivacyCollectedDataTypeEnvironmentScanning',
  'NSPrivacyCollectedDataTypeHands',
  'NSPrivacyCollectedDataTypeHead',
  'NSPrivacyCollectedDataTypeOtherDataTypes'
]);

function parsedManifest(source) {
  try {
    return plist.parse(source);
  } catch {
    return null;
  }
}

function collectedData(source) {
  const manifest = parsedManifest(source);
  return Array.isArray(manifest?.NSPrivacyCollectedDataTypes) ? manifest.NSPrivacyCollectedDataTypes : null;
}

export function hasExactRequiredReasonApiDeclarations(source, expected) {
  const entries = parsedManifest(source)?.NSPrivacyAccessedAPITypes;
  if (!Array.isArray(entries) || entries.length !== expected.length) return false;

  return expected.every(({ type, reasons }) => {
    const matching = entries.filter((entry) => entry?.NSPrivacyAccessedAPIType === type);
    if (matching.length !== 1 || !Array.isArray(matching[0].NSPrivacyAccessedAPITypeReasons)) return false;
    const actualReasons = matching[0].NSPrivacyAccessedAPITypeReasons;
    return actualReasons.length === reasons.length && reasons.every((reason) => actualReasons.includes(reason));
  });
}

export function hasValidCollectedDataPurposes(source) {
  const entries = collectedData(source);
  return Boolean(entries?.length && entries.every((entry) =>
    entry && appleCollectedDataTypes.has(entry.NSPrivacyCollectedDataType) &&
    typeof entry.NSPrivacyCollectedDataTypeLinked === 'boolean' &&
    typeof entry.NSPrivacyCollectedDataTypeTracking === 'boolean' &&
    Array.isArray(entry.NSPrivacyCollectedDataTypePurposes) &&
    entry.NSPrivacyCollectedDataTypePurposes.length > 0 &&
    entry.NSPrivacyCollectedDataTypePurposes.every((purpose) => applePurposes.has(purpose))
  ));
}

export function hasLinkedCustomerSupportDeclaration(source) {
  return hasLinkedAppFunctionalityDeclaration(source, 'NSPrivacyCollectedDataTypeCustomerSupport');
}

export function hasLinkedAppFunctionalityDeclaration(source, dataType) {
  const entries = collectedData(source);
  const matching = entries?.filter((entry) => entry?.NSPrivacyCollectedDataType === dataType);
  return Boolean(matching?.length === 1 && matching[0].NSPrivacyCollectedDataTypeLinked === true &&
    matching[0].NSPrivacyCollectedDataTypeTracking === false &&
    Array.isArray(matching[0].NSPrivacyCollectedDataTypePurposes) &&
    matching[0].NSPrivacyCollectedDataTypePurposes.includes('NSPrivacyCollectedDataTypePurposeAppFunctionality'));
}
