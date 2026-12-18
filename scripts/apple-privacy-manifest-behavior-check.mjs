import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hasLinkedCustomerSupportDeclaration, hasValidCollectedDataPurposes } from './apple-privacy-manifest-check.mjs';

const source = readFileSync('ios/App/App/PrivacyInfo.xcprivacy', 'utf8');
assert.equal(hasValidCollectedDataPurposes(source), true, 'Every declared purpose must be an Apple-listed value');
assert.equal(hasLinkedCustomerSupportDeclaration(source), true, 'Support request data must be declared as linked and non-tracking');

const invalidPurpose = source.replace('NSPrivacyCollectedDataTypePurposeAppFunctionality', 'NSPrivacyCollectedDataTypePurposeCustomerSupport');
assert.notEqual(invalidPurpose, source);
assert.equal(hasValidCollectedDataPurposes(invalidPurpose), false, 'The previously invalid customer-support purpose must be rejected');
const unknownPurpose = source.replace('NSPrivacyCollectedDataTypePurposeAppFunctionality', 'NSPrivacyCollectedDataTypePurposeMadeUp');
assert.equal(hasValidCollectedDataPurposes(unknownPurpose), false, 'Unknown purpose values must be rejected');
const missingPurpose = source.replace(/<key>NSPrivacyCollectedDataTypePurposes<\/key>\s*<array>[\s\S]*?<\/array>/, '<key>NSPrivacyCollectedDataTypePurposes</key><array/>');
assert.notEqual(missingPurpose, source);
assert.equal(hasValidCollectedDataPurposes(missingPurpose), false, 'An empty purpose array must be rejected');
const missingSupport = source.replace('NSPrivacyCollectedDataTypeCustomerSupport', 'NSPrivacyCollectedDataTypeOtherUserContent');
assert.equal(hasLinkedCustomerSupportDeclaration(missingSupport), false, 'An unrelated data category cannot replace support');
const unlinkedSupport = source.replace(/(<string>NSPrivacyCollectedDataTypeCustomerSupport<\/string>\s*<key>NSPrivacyCollectedDataTypeLinked<\/key>\s*)<true\/>/, '$1<false/>');
assert.notEqual(unlinkedSupport, source);
assert.equal(hasLinkedCustomerSupportDeclaration(unlinkedSupport), false, 'Support requests are linked to the submitting account');
const supportTracking = source.replace(/(<string>NSPrivacyCollectedDataTypeCustomerSupport<\/string>\s*<key>NSPrivacyCollectedDataTypeLinked<\/key>\s*<true\/>\s*<key>NSPrivacyCollectedDataTypeTracking<\/key>\s*)<false\/>/, '$1<true/>');
assert.notEqual(supportTracking, source);
assert.equal(hasLinkedCustomerSupportDeclaration(supportTracking), false, 'Tracking support data requires a new privacy review');
for (const purpose of ['ThirdPartyAdvertising', 'DeveloperAdvertising', 'Analytics', 'ProductPersonalization', 'AppFunctionality', 'Other']) {
  const example = source.replace('NSPrivacyCollectedDataTypePurposeAppFunctionality', 'NSPrivacyCollectedDataTypePurpose' + purpose);
  assert.equal(hasValidCollectedDataPurposes(example), true, 'Apple-listed purpose should be recognized: ' + purpose);
}
assert.equal(hasValidCollectedDataPurposes('<plist><dict/></plist>'), false, 'Missing collected-data declarations must be rejected');
console.log('PASS iOS privacy purposes and linked support declaration, including negative cases');
