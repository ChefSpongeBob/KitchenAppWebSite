import { fail, type Actions } from '@sveltejs/kit';
import { hasAcceptedCurrentTerms } from '#lib/server/legal.ts';
import { SHARED_CONTENT_TERMS_MESSAGE } from '#lib/sharedContentTerms.ts';
import type { PageServerLoad } from './$types';
import { deleteUnreferencedDocumentMedia, requireAdmin } from '#lib/server/admin.ts';
import { ensureBusinessSchema } from '#lib/server/business.ts';

const BRAND_MEDIA_PREFIX = '/api/documents/media/';

function extensionFromFilename(name: string) {
  const trimmed = name.trim();
  const dot = trimmed.lastIndexOf('.');
  if (dot <= 0 || dot >= trimmed.length - 1) return '';
  return trimmed.slice(dot + 1).toLowerCase();
}

function extensionFromContentType(contentType: string) {
  if (contentType === 'image/jpeg' || contentType === 'image/pjpeg') return 'jpg';
  return '';
}

function isAllowedLogoUpload(contentType: string, extension: string) {
  const allowedExtensions = ['jpg', 'jpeg'];
  return contentType === 'image/jpeg' || contentType === 'image/pjpeg' || allowedExtensions.includes(extension);
}

async function uploadBrandLogo(
  bucket: NonNullable<App.Locals['MEDIA_BUCKET']>,
  businessId: string,
  file: File
) {
  const contentType = file.type || 'application/octet-stream';
  const filenameExtension = extensionFromFilename(file.name);
  const typeExtension = extensionFromContentType(contentType);
  const extension = filenameExtension || typeExtension || 'jpg';
  const key = `businesses/${businessId}/branding/sidebar-logo-${Date.now()}-${crypto.randomUUID()}.${extension}`;
  try {
    await bucket.put(key, await file.arrayBuffer(), {
      httpMetadata: {
        contentType: contentType === 'image/pjpeg' ? 'image/jpeg' : contentType,
        cacheControl: 'public, max-age=31536000, immutable'
      }
    });
  } catch (error) {
    await bucket.delete(key).catch(() => console.warn('Brand logo cleanup unavailable.'));
    throw error;
  }

  const encodedKey = key
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');

  return {
    key,
    url: `${BRAND_MEDIA_PREFIX}${encodedKey}`
  };
}

export const load: PageServerLoad = async ({ locals }) => {
  requireAdmin(locals.userRole);
  const db = locals.DB;

  if (!db) {
    return {
      branding: {
        businessName: locals.businessName ?? '',
        logoUrl: locals.businessLogoUrl ?? null
      }
    };
  }

  await ensureBusinessSchema(db);
  const branding = locals.businessId
    ? await db
        .prepare(
          `
          SELECT name, sidebar_logo_url
          FROM businesses
          WHERE id = ?
          LIMIT 1
          `
        )
        .bind(locals.businessId)
        .first<{ name: string; sidebar_logo_url: string | null }>()
    : null;

  return {
    branding: {
      businessName: branding?.name ?? locals.businessName ?? '',
      logoUrl: branding?.sidebar_logo_url ?? locals.businessLogoUrl ?? null
    }
  };
};

export const actions: Actions = {
  save_branding: async ({ request, locals }) => {
    requireAdmin(locals.userRole);
    const db = locals.DB;
    if (!db) {
      return fail(503, { error: 'Database is not configured.' });
    }
    if (!locals.businessId) {
      return fail(400, { error: 'No active business was found for this account.' });
    }

    await ensureBusinessSchema(db);
    const formData = await request.formData();
    const businessName = String(formData.get('business_name') ?? '').trim();
    const removeLogo = String(formData.get('remove_logo') ?? '').trim() === '1';

    if (!businessName) {
      return fail(400, { error: 'Restaurant name is required.' });
    }
    if (businessName.length > 80) {
      return fail(400, { error: 'Restaurant name must be 80 characters or fewer.' });
    }

    const existing = await db
      .prepare(
        `
        SELECT name, sidebar_logo_url
        FROM businesses
        WHERE id = ?
        LIMIT 1
        `
      )
      .bind(locals.businessId)
      .first<{ name: string; sidebar_logo_url: string | null }>();

    if (!existing) return fail(404, { error: 'Restaurant not found.' });
    const businessId = locals.businessId;
    const previousLogoUrl = existing.sidebar_logo_url;
    let logoUrl = removeLogo ? null : previousLogoUrl;
    let uploadedUrl = '';

    const upload = formData.get('sidebar_logo');
    if (upload instanceof File && upload.size > 0) {
      if (!locals.userId || !await hasAcceptedCurrentTerms(db, locals.userId)) {
        return fail(428, { error: SHARED_CONTENT_TERMS_MESSAGE });
      }
      if (upload.size > 5 * 1024 * 1024) {
        return fail(400, { error: 'Logo upload must be 5MB or smaller.' });
      }

      const contentType = upload.type || 'application/octet-stream';
      const extension = extensionFromFilename(upload.name);
      if (!isAllowedLogoUpload(contentType, extension)) {
        return fail(400, { error: 'Logo must be a JPG image (.jpg or .jpeg).' });
      }

      if (!locals.MEDIA_BUCKET) {
        return fail(503, { error: 'Media bucket is not configured. Logo upload is unavailable.' });
      }

      try {
        const uploaded = await uploadBrandLogo(locals.MEDIA_BUCKET, businessId, upload);
        logoUrl = uploaded.url;
        uploadedUrl = uploaded.url;
      } catch {
        return fail(503, { error: 'Logo upload is unavailable. Please try again.' });
      }
    }

    try {
      const result = await db
        .prepare(
          `
          UPDATE businesses
          SET name = ?, sidebar_logo_url = ?, updated_at = ?
          WHERE id = ? AND name IS ? AND sidebar_logo_url IS ?
          `
        )
        .bind(businessName, logoUrl, Math.floor(Date.now() / 1000), businessId, existing.name, previousLogoUrl)
        .run();
      if (!result.meta.changes) {
        if (uploadedUrl) await deleteUnreferencedDocumentMedia(db, locals, businessId, uploadedUrl, { staged: true })
          .catch(() => console.warn('Brand logo cleanup unavailable.'));
        return fail(409, { error: 'Branding changed. Refresh and try again.' });
      }
    } catch {
      if (uploadedUrl) await deleteUnreferencedDocumentMedia(db, locals, businessId, uploadedUrl, { staged: true })
        .catch(() => console.warn('Brand logo cleanup unavailable.'));
      return fail(503, { error: 'Branding could not be saved. Please try again.' });
    }

    if (previousLogoUrl && previousLogoUrl !== logoUrl) {
      await deleteUnreferencedDocumentMedia(db, locals, businessId, previousLogoUrl)
        .catch(() => console.warn('Brand logo cleanup unavailable.'));
    }

    locals.businessName = businessName;
    locals.businessLogoUrl = logoUrl;

    return {
      success: true,
      message: 'Sidebar branding updated.'
    };
  }
};
