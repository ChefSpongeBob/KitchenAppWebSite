import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import ts from 'typescript';
import { stringifySetCookie } from 'cookie';

export const serializeTestCookie = (name, value, options) => stringifySetCookie({ name, value, httpOnly: true, sameSite: 'lax', secure: true, ...options });

const require = createRequire(import.meta.url);
export const kit = {
  fail: (status, data) => ({ status, data }),
  error: (status, message) => { throw Object.assign(new Error(message), { status, body: { message } }); },
  redirect: (status, location) => { throw Object.assign(new Error('Redirect'), { status, location }); },
  isRedirect: error => Boolean(error?.location),
  isHttpError: error => Boolean(error?.status && !error?.location),
  json: (body, init) => Response.json(body, init)
};

export function createTestD1(source) {
  const sqlite = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
  sqlite.exec(source ?? readFileSync('scripts/fixtures/current-schema.sql', 'utf8'));
  sqlite.exec('PRAGMA foreign_keys=ON');
  if (source === undefined) {
    sqlite.exec('BEGIN');
    try {
      sqlite.exec(readFileSync('migrations/0111_tenant_content_slug_uniqueness.sql', 'utf8'));
      sqlite.exec(readFileSync('migrations/0112_staff_email_verification.sql', 'utf8'));
      sqlite.exec(readFileSync('migrations/0113_staff_diagnostics_dashboard.sql', 'utf8'));
      sqlite.exec(readFileSync('migrations/0114_staff_operations_support.sql', 'utf8'));
      sqlite.exec(readFileSync('migrations/0115_business_time_zone.sql', 'utf8'));
      sqlite.exec(readFileSync('migrations/0116_checklist_completed_runs.sql', 'utf8'));
      sqlite.exec(readFileSync('migrations/0117_staff_reservation_versions.sql', 'utf8'));
      sqlite.exec(readFileSync('migrations/0118_staff_deletion_review.sql', 'utf8'));
      sqlite.exec(readFileSync('migrations/0119_employee_hr_correction_history.sql', 'utf8'));
      sqlite.exec(readFileSync('migrations/0120_verified_account_lifecycle.sql', 'utf8'));
      sqlite.exec(readFileSync('migrations/0121_i9_upload_evidence.sql', 'utf8'));
      sqlite.exec(readFileSync('migrations/0122_account_business_closures.sql', 'utf8'));
      sqlite.exec(readFileSync('migrations/0123_document_media_cleanup_retry.sql', 'utf8'));
      sqlite.exec('COMMIT');
    } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
  }
  let queryCount = 0;
  function prepare(sql) {
    let values = [];
    const statement = {
      bind(...input) {
        if (input.length > 100) throw new Error(`D1 bound-parameter limit exceeded: ${input.length} > 100`);
        values = input;
        return statement;
      },
      async first(column) {
        queryCount++;
        const row = sqlite.prepare(sql).get(...values) ?? null;
        return column && row ? row[column] : row;
      },
      async all() {
        queryCount++;
        return { success: true, results: sqlite.prepare(sql).all(...values), meta: {} };
      },
      async run() {
        queryCount++;
        const statement = sqlite.prepare(sql);
        const before = sqlite.prepare('SELECT total_changes() AS n').get().n;
        const rows = statement.columns().length ? statement.all(...values) : null;
        const result = rows ? null : statement.run(...values);
        const changes = Number(sqlite.prepare('SELECT total_changes() AS n').get().n - before);
        return { success: true, results: rows ?? [], meta: { changes, last_row_id: Number(result?.lastInsertRowid ?? 0) } };
      }
    };
    return statement;
  }
  const db = { prepare, async batch(statements) {
    sqlite.exec('BEGIN');
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      sqlite.exec('COMMIT');
      return results;
    } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
  } };
  return { sqlite, db, get queryCount() { return queryCount; }, close: () => sqlite.close() };
}

export function loadServerModules(overrides = {}) {
  const cache = new Map();
  const common = { '$app/env': { dev: false, building: false, browser: false }, '@sveltejs/kit': kit,
    'cloudflare:workers': { waitUntil() { throw new Error('No request execution context in this isolated Node test.'); } }, ...overrides };
  function load(file) {
    const path = resolve(file);
    if (cache.has(path)) return cache.get(path);
    const exports = {};
    cache.set(path, exports);
    const source = ts.transpileModule(readFileSync(path, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
    }).outputText;
    new Function('require', 'exports', source)(name => {
      if (name in common) return common[name];
      if (name.startsWith('#lib/') || name.startsWith('.')) {
        const base = name.startsWith('#lib/') ? resolve('src/lib', name.slice(5)) : resolve(dirname(path), name);
        const target = [base, base + '.ts', base + '.js', base + '/index.ts'].find(candidate => existsSync(candidate));
        if (!target) throw Error(`Missing module ${name} from ${file}`);
        return load(target);
      }
      return require(name);
    }, exports);
    return exports;
  }
  return load;
}

export function formRequest(fields, path = '/admin/schedule') {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.set(key, String(value));
  return new Request('https://criminiops.com' + path, { method: 'POST', body,
    headers: { origin: 'https://criminiops.com' } });
}
