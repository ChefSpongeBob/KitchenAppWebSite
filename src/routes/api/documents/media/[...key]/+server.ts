import type { RequestHandler } from './$types';
import type { R2ObjectBody } from '@cloudflare/workers-types';
import { logOperationalEvent } from '#lib/server/observability.ts';
import { hasBusinessCapability } from '#lib/server/permissions.ts';
import { canAccessEmployeeSensitiveData } from '#lib/server/sensitive.ts';
import { confirmHrMediaRead, readHrFileAuthority } from '#lib/server/hrFileWrites.ts';
import { documentFeatureKey } from '#lib/features/appFeatures.ts';
import { featureAccessForLocals } from '#lib/server/featureAccess.ts';
import { decryptI9UploadEvidence } from '#lib/server/i9AuditEvidence.ts';

type OnboardingMediaRecord = {
  user_id: string;
  business_id: string;
  package_id: string | null;
  record_id: string;
  record_kind: string;
};

function onboardingReference(record: OnboardingMediaRecord, fileUrl: string) {
  const values = [record.record_id, record.business_id, record.user_id, record.package_id];
  switch (record.record_kind) {
    case 'item':
      return { condition: `EXISTS (SELECT 1 FROM employee_onboarding_items WHERE id = ? AND business_id = ?
        AND user_id = ? AND package_id IS ? AND (file_url = ? OR source_file_url = ?))`, values: [...values, fileUrl, fileUrl] };
    case 'i9_verification':
      return { condition: `EXISTS (SELECT 1 FROM employee_i9_verifications WHERE id = ? AND business_id = ?
        AND user_id = ? AND package_id IS ? AND completed_i9_file_url = ?)`, values: [...values, fileUrl] };
    case 'i9_document_copy':
      return { condition: `EXISTS (SELECT 1 FROM employee_i9_document_copies c JOIN employee_i9_verifications v
        ON v.id = c.verification_id AND v.business_id = c.business_id AND v.user_id = c.user_id
        WHERE c.id = ? AND c.business_id = ? AND c.user_id = ? AND v.package_id IS ? AND c.file_url = ?)`, values: [...values, fileUrl] };
    case 'revision':
      return { condition: `EXISTS (SELECT 1 FROM employee_onboarding_revisions WHERE id = ? AND business_id = ?
        AND user_id = ? AND package_id IS ? AND (file_url = ? OR source_file_url = ?))`, values: [...values, fileUrl, fileUrl] };
    case 'direct_i9':
      return { condition: `EXISTS (SELECT 1 FROM employee_compliance_documents WHERE id = ? AND business_id = ?
        AND user_id = ? AND ? IS NULL AND file_url = ? AND document_type = 'i9_direct' AND onboarding_item_id IS NULL)`, values: [...values, fileUrl] };
    default: return null;
  }
}

function decodeMediaKey(value: string) {
  try {
    return value
      .split('/')
      .map((part) => decodeURIComponent(part))
      .join('/');
  } catch {
    return '';
  }
}

export const GET: RequestHandler = async ({ params, locals, request }) => {
  const bucket = locals.env.DOC_MEDIA;
  if (!bucket) {
    logOperationalEvent({
      level: 'error',
      event: 'document_media_bucket_missing',
      request,
      businessId: locals.businessId,
      userId: locals.userId,
      status: 503
    });
    return new Response('Document media bucket not configured.', { status: 503 });
  }

  const key = decodeMediaKey(params.key);
  if (key.startsWith('temperature-reports/')) return new Response('Not found.', { status: 404 });

  if (!key || key.includes('..') || key.startsWith('/') || key.includes('\\')) {
    return new Response('Missing media key.', { status: 400 });
  }

  if (!locals.userId || !locals.DB || !locals.businessId) {
    logOperationalEvent({
      level: 'warn',
      event: 'document_media_access_denied',
      request,
      status: 401,
      metadata: { reason: 'missing_session' }
    });
    return new Response('Unauthorized.', { status: 401 });
  }

  const encodedKey = key
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  const fileUrl = `/api/documents/media/${encodedKey}`;
  const businessMediaPrefix = `businesses/${locals.businessId}/`;
  let onboardingAccess: { authority: NonNullable<Awaited<ReturnType<typeof readHrFileAuthority>>>;
    record: OnboardingMediaRecord | null; condition: string; values: (string | number | null)[] } | null = null;

  if (key.includes('/employee-onboarding/')) {
    if (key.startsWith('businesses/') && !key.startsWith(businessMediaPrefix)) {
      return new Response('Not found.', { status: 404, headers: { 'cache-control': 'private, no-store' } });
    }
    let record = await locals.DB
      .prepare(
        `
        SELECT user_id, business_id, package_id, id AS record_id, 'item' AS record_kind
        FROM employee_onboarding_items
        WHERE (file_url = ? OR source_file_url = ?)
          AND business_id = ?
        ORDER BY CASE WHEN user_id = ? THEN 0 ELSE 1 END
        LIMIT 1
        `
      )
      .bind(fileUrl, fileUrl, locals.businessId, locals.userId)
      .first<OnboardingMediaRecord>();

    if (!record) {
      record = await locals.DB
        .prepare(
          `
          SELECT user_id, business_id, package_id, record_id, record_kind FROM (
          SELECT user_id, business_id, package_id, id AS record_id, 'i9_verification' AS record_kind
          FROM employee_i9_verifications
          WHERE completed_i9_file_url = ? AND business_id = ?
          UNION ALL
          SELECT c.user_id, c.business_id, v.package_id, c.id, 'i9_document_copy'
          FROM employee_i9_document_copies c
          JOIN employee_i9_verifications v ON v.id = c.verification_id
            AND v.business_id = c.business_id AND v.user_id = c.user_id
          WHERE c.file_url = ? AND c.business_id = ?
          UNION ALL
          SELECT user_id, business_id, package_id, id, 'revision' FROM employee_onboarding_revisions
          WHERE (file_url = ? OR source_file_url = ?) AND business_id = ?
          UNION ALL
          SELECT user_id, business_id, NULL, id, 'direct_i9' FROM employee_compliance_documents
          WHERE file_url = ? AND business_id = ? AND document_type = 'i9_direct' AND onboarding_item_id IS NULL
          ) ORDER BY CASE WHEN user_id = ? THEN 0 ELSE 1 END
          LIMIT 1
          `
        )
        .bind(fileUrl, locals.businessId, fileUrl, locals.businessId, fileUrl, fileUrl, locals.businessId,
          fileUrl, locals.businessId, locals.userId)
        .first<OnboardingMediaRecord>();
    }

    const canReadEmployeeOnboardingMedia =
      record &&
      (await canAccessEmployeeSensitiveData(
        locals.DB,
        locals.businessId,
        locals.userId,
        locals.businessRole,
        record.user_id,
        locals.businessPermissionTemplate,
        locals.businessCapabilities
      ));

    if (record && !canReadEmployeeOnboardingMedia) {
      logOperationalEvent({
        level: 'warn',
        event: 'document_media_access_denied',
        request,
        businessId: locals.businessId,
        userId: locals.userId,
        status: 403,
        metadata: { reason: 'employee_onboarding_owner_mismatch' }
      });
      return new Response('Forbidden.', { status: 403 });
    }

    if (record) {
      const authority = await readHrFileAuthority(locals.DB, locals.businessId, locals.userId, 'media', record.user_id);
      const reference = onboardingReference(record, fileUrl);
      if (!authority || !reference) return new Response('Forbidden.', { status: 403, headers: { 'cache-control': 'private, no-store' } });
      onboardingAccess = { authority, record, ...reference };
    } else {
      const templateRecord = await locals.DB
        .prepare(
          `
          SELECT id
          FROM employee_onboarding_template_items
          WHERE source_file_url = ?
            AND business_id = ?
            AND COALESCE(is_active, 1) = 1
          LIMIT 1
          `
        )
        .bind(fileUrl, locals.businessId)
        .first<{ id: string }>();

      const canReadOnboardingTemplateMedia = hasBusinessCapability(
        locals.businessRole,
        locals.businessPermissionTemplate,
        'view_sensitive_employee_data',
        locals.businessCapabilities
      );

      if (!templateRecord || !canReadOnboardingTemplateMedia) {
        logOperationalEvent({
          level: 'warn',
          event: 'document_media_not_found',
          request,
          businessId: locals.businessId,
          userId: locals.userId,
          status: 404,
          metadata: { reason: 'onboarding_record_missing' }
        });
        return new Response('Not found.', { status: 404 });
      }
      const authority = await readHrFileAuthority(locals.DB, locals.businessId, locals.userId, 'media_template');
      if (!authority) return new Response('Not found.', { status: 404, headers: { 'cache-control': 'private, no-store' } });
      onboardingAccess = { authority, record: null,
        condition: `EXISTS (SELECT 1 FROM employee_onboarding_template_items WHERE id = ? AND business_id = ?
          AND source_file_url = ? AND COALESCE(is_active, 1) = 1)`, values: [templateRecord.id, locals.businessId, fileUrl] };
    }
  } else {
    if (key.startsWith('businesses/') && !key.startsWith(businessMediaPrefix)) {
      logOperationalEvent({
        level: 'warn',
        event: 'document_media_cross_tenant_key_blocked',
        request,
        businessId: locals.businessId,
        userId: locals.userId,
        status: 404,
        metadata: { reason: 'business_prefix_mismatch' }
      });
      return new Response('Not found.', { status: 404 });
    }

    const documentRecords = await locals.DB
      .prepare(
        `
        SELECT id, slug, section, category
        FROM documents
        WHERE file_url IN (?1, 'https://criminiops.com' || ?1, 'https://criminikitchenappwebsite.pages.dev' || ?1)
          AND business_id = ?2
          AND COALESCE(is_active, 1) = 1
        `
      )
      .bind(fileUrl, locals.businessId)
      .all<{ id: string; slug: string; section: string; category: string }>();

    const featureAccess = featureAccessForLocals(locals);
    if ((documentRecords.results ?? []).some((document) => !featureAccess[documentFeatureKey(document)])) {
      return new Response('Forbidden.', { status: 403, headers: { 'cache-control': 'private, no-store' } });
    }

    if (!documentRecords.results?.length) {
      const brandingRecord = await locals.DB
        .prepare(
          `
          SELECT id
          FROM businesses
          WHERE id = ?1
            AND sidebar_logo_url IN (?2, 'https://criminiops.com' || ?2, 'https://criminikitchenappwebsite.pages.dev' || ?2)
          LIMIT 1
          `
        )
        .bind(locals.businessId, fileUrl)
        .first<{ id: string }>();

      if (!brandingRecord) {
        logOperationalEvent({
          level: 'warn',
          event: 'document_media_not_found',
          request,
          businessId: locals.businessId,
          userId: locals.userId,
          status: 404,
          metadata: { reason: 'record_missing' }
        });
        return new Response('Not found.', { status: 404 });
      }
    }
  }

  if (onboardingAccess && !locals.sessionId) {
    return new Response('Unauthorized.', { status: 401, headers: { 'cache-control': 'private, no-store' } });
  }
  let object: R2ObjectBody | null;
  try {
    object = await bucket.get(key);
  } catch {
    logOperationalEvent({
      level: 'error',
      event: 'document_media_storage_unavailable',
      request,
      businessId: locals.businessId,
      userId: locals.userId,
      status: 503
    });
    return new Response('Document temporarily unavailable. Please try again.', {
      status: 503, headers: { 'cache-control': 'private, no-store' }
    });
  }
  if (!object) {
    logOperationalEvent({
      level: 'warn',
      event: 'document_media_object_missing',
      request,
      businessId: locals.businessId,
      userId: locals.userId,
      status: 404
    });
    return new Response('Not found.', { status: 404 });
  }

  let checkedI9Bytes: ArrayBuffer | null = null;
  if (onboardingAccess?.record?.record_kind === 'direct_i9') {
    const record = onboardingAccess.record;
    const evidenceSql = `SELECT json_array(c.i9_upload_audit_id, a.action, a.actor_user_id, a.created_at,
      a.metadata_json, a.i9_evidence_json) AS proof FROM employee_compliance_documents c
      LEFT JOIN employee_sensitive_record_audit a ON a.id = c.i9_upload_audit_id
        AND a.business_id = c.business_id AND a.user_id = c.user_id
      WHERE c.id = ? AND c.business_id = ? AND c.user_id = ?`;
    const evidenceValues = [record.record_id, record.business_id, record.user_id];
    try {
      const row = await locals.DB.prepare(evidenceSql).bind(...evidenceValues).first<{ proof: string }>();
      if (!row) throw new Error('Missing I-9 reference.');
      const [auditId, action, actorId, createdAt, metadata, encrypted] = JSON.parse(row.proof) as
        [string | null, string | null, string | null, number | null, string | null, string | null];
      if (auditId) {
        if (!encrypted || !metadata || !createdAt || object.size <= 0 || object.size > 15 * 1024 * 1024) throw new Error('Missing I-9 evidence.');
        const evidence = await decryptI9UploadEvidence(locals.env, record.business_id, record.user_id, auditId, encrypted);
        if (action !== evidence.action || createdAt !== evidence.createdAt || evidence.documentId !== record.record_id ||
            JSON.parse(metadata).recordId !== record.record_id || (actorId !== null && actorId !== evidence.actorId)) throw new Error('Changed I-9 evidence.');
        checkedI9Bytes = await object.arrayBuffer();
        const digest = await crypto.subtle.digest('SHA-256', checkedI9Bytes);
        const hash = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
        if (checkedI9Bytes.byteLength !== object.size || hash !== evidence.sha256) throw new Error('Changed I-9 file.');
      }
      onboardingAccess.condition += ` AND (${evidenceSql}) IS ?`;
      onboardingAccess.values.push(...evidenceValues, row.proof);
    } catch {
      logOperationalEvent({ level: 'error', event: 'document_media_integrity_failed', request,
        businessId: locals.businessId, userId: locals.userId, status: 503 });
      return new Response('Document temporarily unavailable.', { status: 503, headers: { 'cache-control': 'private, no-store' } });
    }
  }

  if (onboardingAccess) {
    const record = onboardingAccess.record;
    const outcome = await confirmHrMediaRead(locals.DB, request, onboardingAccess.authority, {
      sessionId: locals.sessionId!, targetUserId: record?.user_id, condition: onboardingAccess.condition,
      values: onboardingAccess.values, metadata: record ? { keyType: 'employee_onboarding', packageId: record.package_id,
        recordKind: record.record_kind, recordId: record.record_id } : undefined,
      i9Actor: record?.record_kind === 'direct_i9' ? { env: locals.env } : undefined
    });
    if (outcome !== 'saved') {
      if (outcome === 'changed') return new Response('Access or document changed. Refresh and try again.',
        { status: 409, headers: { 'cache-control': 'private, no-store' } });
      logOperationalEvent({ level: 'error', event: 'document_media_audit_failed', request,
        businessId: locals.businessId, userId: locals.userId, status: 503 });
      return new Response('Document temporarily unavailable.', { status: 503, headers: { 'cache-control': 'private, no-store' } });
    }
  }

  const headers = new Headers();
  const contentType = object.httpMetadata?.contentType ?? '';
  if (['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(contentType)) {
    headers.set('content-type', contentType);
  } else {
    headers.set('content-type', 'application/octet-stream');
    headers.set('content-disposition', 'attachment');
  }
  headers.set('x-content-type-options', 'nosniff');
  headers.set('cache-control', 'private, no-store');
  headers.set('etag', object.httpEtag);

  return new Response(checkedI9Bytes ?? object.body as unknown as BodyInit, { headers });
};
