import { DOCUMENT_MEDIA_APP_ORIGINS, documentMediaReferenceSql } from '#lib/server/documentMediaReferences.ts';
import { heldWorkspaceBusinesses } from '#lib/server/recordHolds.ts';
import { logOperationalError } from '#lib/server/observability.ts';

type DB = App.RuntimeEnv['DB'];
type Bucket = NonNullable<App.Locals['MEDIA_BUCKET']>;
type RetryRow = { business_id: string; object_key: string; attempt_count: number; generation: number };

const MAX_BATCH = 25;
const RETRY_SECONDS = 5 * 60;
const HOLD_RECHECK_SECONDS = 60 * 60;

export function documentMediaKeyFromUrl(fileUrl: string) {
  const prefix = '/api/documents/media/';
  if (!fileUrl.startsWith(prefix)) {
    const url = new URL(fileUrl);
    if (!DOCUMENT_MEDIA_APP_ORIGINS.some(origin => origin === url.origin)) return null;
    fileUrl = url.pathname;
    if (!fileUrl.startsWith(prefix)) return null;
  }
  const encoded = fileUrl.slice(prefix.length).trim();
  if (!encoded) return null;
  return encoded.split('/').map(part => decodeURIComponent(part)).join('/');
}

function scopedKey(businessId: string, key: string) {
  const root = `businesses/${businessId}/`;
  if (!businessId || !key.startsWith(root)) return false;
  const tail = key.slice(root.length);
  return ['documents/', 'employee-onboarding/', 'branding/'].some(folder => tail.startsWith(folder) && tail.length > folder.length);
}

function canonicalUrl(key: string) {
  return `/api/documents/media/${key.split('/').map(encodeURIComponent).join('/')}`;
}

async function unreferencedUrls(db: DB, businessId: string, urls: string[]) {
  if (!urls.length) return [];
  const rows = await db.prepare(`
    SELECT value AS url FROM json_each(?2) candidate
    WHERE EXISTS (SELECT 1 FROM businesses WHERE id = ?1)
      AND NOT EXISTS (SELECT 1 FROM documents WHERE business_id = ?1 AND ${documentMediaReferenceSql('candidate.value')})
      AND NOT EXISTS (SELECT 1 FROM businesses WHERE id = ?1 AND ${documentMediaReferenceSql('candidate.value', 'sidebar_logo_url')})
      AND NOT EXISTS (SELECT 1 FROM employee_onboarding_template_items WHERE business_id = ?1 AND ${documentMediaReferenceSql('candidate.value', 'source_file_url')})
      AND NOT EXISTS (SELECT 1 FROM employee_onboarding_items WHERE business_id = ?1 AND (${documentMediaReferenceSql('candidate.value')} OR ${documentMediaReferenceSql('candidate.value', 'source_file_url')}))
      AND NOT EXISTS (SELECT 1 FROM employee_compliance_documents WHERE business_id = ?1 AND ${documentMediaReferenceSql('candidate.value')})
      AND NOT EXISTS (SELECT 1 FROM employee_i9_verifications WHERE business_id = ?1 AND ${documentMediaReferenceSql('candidate.value', 'completed_i9_file_url')})
      AND NOT EXISTS (SELECT 1 FROM employee_i9_document_copies WHERE business_id = ?1 AND ${documentMediaReferenceSql('candidate.value')})
      AND NOT EXISTS (SELECT 1 FROM employee_onboarding_revisions WHERE business_id = ?1
        AND (${documentMediaReferenceSql('candidate.value')} OR ${documentMediaReferenceSql('candidate.value', 'source_file_url')}))
  `).bind(businessId, JSON.stringify(urls)).all<{ url: string }>();
  return (rows.results ?? []).map(row => row.url);
}

async function queueRetry(db: DB, businessId: string, keys: string[], now: number, attempted: boolean) {
  if (!keys.length) return;
  try {
    await db.prepare(`INSERT INTO document_media_cleanup_retries
      (business_id, object_key, queued_at, next_attempt_at, attempt_count, generation)
      SELECT ?1, value, ?3, ?4, ?5, 1 FROM json_each(?2) WHERE true
      ON CONFLICT(business_id, object_key) DO UPDATE SET
        next_attempt_at = MIN(document_media_cleanup_retries.next_attempt_at, excluded.next_attempt_at),
        attempt_count = document_media_cleanup_retries.attempt_count + excluded.attempt_count,
        generation = document_media_cleanup_retries.generation + 1`)
      .bind(businessId, JSON.stringify(keys), now, now + (attempted ? RETRY_SECONDS : HOLD_RECHECK_SECONDS), attempted ? 1 : 0).run();
  } catch {
    logOperationalError({ event: 'document_media_cleanup_retry_queue_failed', businessId,
      metadata: { phase: 'queue', object_count: keys.length } });
    throw new Error('Document media cleanup retry could not be recorded.');
  }
}

export async function deleteUnreferencedDocumentMedia(db: DB, locals: App.Locals, businessId: string,
  fileUrl: string | string[], options: { staged?: boolean } = {}) {
  if (!locals.MEDIA_BUCKET) return;
  const candidates = new Map<string, string>();
  for (const url of typeof fileUrl === 'string' ? [fileUrl] : fileUrl) {
    try {
      const key = documentMediaKeyFromUrl(url);
      if (key && scopedKey(businessId, key)) candidates.set(canonicalUrl(key), key);
    } catch { /* Malformed legacy URLs do not authorize object deletion. */ }
  }
  const urls = Array.from(candidates.keys());
  for (let offset = 0; offset < urls.length; offset += 1000) {
    const unreferenced = await unreferencedUrls(db, businessId, urls.slice(offset, offset + 1000));
    const keys = unreferenced.map(url => candidates.get(url)!);
    if (!keys.length) continue;
    const now = Math.floor(Date.now() / 1000);
    if (!options.staged && (await heldWorkspaceBusinesses(db, [businessId])).has(businessId)) {
      await queueRetry(db, businessId, keys, now, false);
      continue;
    }
    try {
      await locals.MEDIA_BUCKET.delete(keys.length === 1 ? keys[0] : keys);
    } catch (error) {
      await queueRetry(db, businessId, keys, now, true);
      throw error;
    }
    await db.prepare(`DELETE FROM document_media_cleanup_retries
      WHERE business_id = ?1 AND object_key IN (SELECT value FROM json_each(?2))`)
      .bind(businessId, JSON.stringify(keys)).run();
  }
}

export async function retryDocumentMediaCleanup(db: DB, bucket: Bucket, now = Math.floor(Date.now() / 1000), limit = MAX_BATCH) {
  const due = await db.prepare(`SELECT business_id, object_key, attempt_count, generation
    FROM document_media_cleanup_retries WHERE next_attempt_at <= ?1
    ORDER BY next_attempt_at, business_id, object_key LIMIT ?2`)
    .bind(now, Math.min(MAX_BATCH, Math.max(1, Math.trunc(limit)))).all<RetryRow>();
  const summary = { processed: 0, removed: 0, deferred: 0, referenced: 0, failed: 0 };
  for (const row of due.results ?? []) {
    summary.processed++;
    if (!scopedKey(row.business_id, row.object_key)) {
      summary.failed++;
      continue;
    }
    const where = `business_id = ?1 AND object_key = ?2 AND generation = ?3`;
    if ((await heldWorkspaceBusinesses(db, [row.business_id])).has(row.business_id)) {
      await db.prepare(`UPDATE document_media_cleanup_retries SET next_attempt_at = ?4 WHERE ${where}`)
        .bind(row.business_id, row.object_key, row.generation, now + HOLD_RECHECK_SECONDS).run();
      summary.deferred++;
      continue;
    }
    const url = canonicalUrl(row.object_key);
    if (!(await unreferencedUrls(db, row.business_id, [url])).includes(url)) {
      await db.prepare(`DELETE FROM document_media_cleanup_retries WHERE ${where}`)
        .bind(row.business_id, row.object_key, row.generation).run();
      summary.referenced++;
      continue;
    }
    // Recheck the hold immediately before the irreversible R2 operation.
    if ((await heldWorkspaceBusinesses(db, [row.business_id])).has(row.business_id)) {
      await db.prepare(`UPDATE document_media_cleanup_retries SET next_attempt_at = ?4 WHERE ${where}`)
        .bind(row.business_id, row.object_key, row.generation, now + HOLD_RECHECK_SECONDS).run();
      summary.deferred++;
      continue;
    }
    try {
      await bucket.delete(row.object_key);
      await db.prepare(`DELETE FROM document_media_cleanup_retries WHERE ${where}`)
        .bind(row.business_id, row.object_key, row.generation).run();
      summary.removed++;
    } catch {
      const next = now + Math.min(24 * 60 * 60, RETRY_SECONDS * 2 ** Math.min(8, row.attempt_count));
      await db.prepare(`UPDATE document_media_cleanup_retries
        SET attempt_count = attempt_count + 1, next_attempt_at = ?4 WHERE ${where}`)
        .bind(row.business_id, row.object_key, row.generation, next).run();
      summary.failed++;
    }
  }
  return summary;
}
