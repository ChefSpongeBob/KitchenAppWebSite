import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

function assertIncludes(file, needle, message) {
  const source = read(file);
  if (!source.includes(needle)) {
    throw new Error(`${message}\nMissing in ${file}: ${needle}`);
  }
  console.log(`PASS: ${message}`);
}

function assertNotIncludes(file, needle, message) {
  const source = read(file);
  if (source.includes(needle)) {
    throw new Error(`${message}\nForbidden in ${file}: ${needle}`);
  }
  console.log(`PASS: ${message}`);
}

for (const file of [
  'src/routes/api/temps/+server.ts'
]) {
  assertNotIncludes(file, 'singleActiveBusinessId', `${file} does not guess tenant context`);
}

assertNotIncludes(
  'src/lib/server/announcements.ts',
  'WHERE business_id = ? OR id = ?',
  'announcements never fall back to an ID outside the selected restaurant'
);

assertNotIncludes(
  'src/lib/server/employeeSpotlight.ts',
  'WHERE business_id = ? OR id = ?',
  'employee spotlight never falls back to an ID outside the selected restaurant'
);

console.log('\nTenant isolation check passed.');
