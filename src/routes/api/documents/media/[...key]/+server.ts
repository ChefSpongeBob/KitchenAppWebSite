import type { RequestHandler } from './$types';
import { logOperationalEvent } from '#lib/server/observability.ts';
import { hasBusinessCapability } from '#lib/server/permissions.ts';
import { canAccessEmployeeSensitiveData, writeSensitiveRecordAudit } from '#lib/server/sensitive.ts';
import { documentFeatureKey } from '#lib/features/appFeatures.ts';
import { featureAccessForLocals } from '#lib/server/featureAccess.ts';

type OnboardingMediaRecord = {
  user_id: string;
  business_id: string;
  package_id: string | null;
  record_id: string;
  record_kind: string;
};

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
  let onboardingRecord: OnboardingMediaRecord | null = null;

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

    onboardingRecord = record;

    if (!record) {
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
        WHERE file_url = ?
          AND business_id = ?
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

      if (!templateRecord) {
        const brandingRecord = await locals.DB
          .prepare(
            `
            SELECT id
            FROM businesses
            WHERE id = ?
              AND sidebar_logo_url = ?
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
  }

  const object = await bucket.get(key);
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

  if (onboardingRecord) {
    try {
      await writeSensitiveRecordAudit(locals.DB, {
        businessId: locals.businessId,
        userId: onboardingRecord.user_id,
        actorUserId: locals.userId,
        action: 'employee_onboarding_media_read',
        request,
        metadata: { keyType: 'employee_onboarding', packageId: onboardingRecord.package_id,
          recordKind: onboardingRecord.record_kind, recordId: onboardingRecord.record_id }
      });
    } catch {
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

  return new Response(object.body as unknown as BodyInit, { headers });
};
