import assert from 'node:assert/strict';
import { loadServerModules } from './helpers/test-d1.mjs';

const { getRegistrationAgeStatus } = loadServerModules()('src/lib/ageEligibility.ts');
const date = (year, month, day) =>
	`${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

assert.equal(getRegistrationAgeStatus('2013-12-25', new Date('2026-12-25T23:59:59Z')), 'eligible');
assert.equal(getRegistrationAgeStatus('2013-12-26', new Date('2026-12-25T12:00:00Z')), 'underage');
assert.equal(getRegistrationAgeStatus('2013-12-24', new Date('2026-12-25T00:00:00Z')), 'eligible');
assert.equal(getRegistrationAgeStatus('2026-12-26', new Date('2026-12-25T12:00:00Z')), 'invalid');
assert.equal(getRegistrationAgeStatus('2013-02-29', new Date('2026-12-25T12:00:00Z')), 'invalid');
assert.equal(getRegistrationAgeStatus('', new Date('2026-12-25T12:00:00Z')), 'invalid');
assert.equal(getRegistrationAgeStatus(date(2012, 2, 29), new Date('2025-02-28T12:00:00Z')), 'underage');
assert.equal(getRegistrationAgeStatus(date(2012, 2, 29), new Date('2025-03-01T00:00:00Z')), 'eligible');

console.log('PASS age eligibility: exact 13th birthday, day-before boundary, leap-day birthday, invalid and future dates');
