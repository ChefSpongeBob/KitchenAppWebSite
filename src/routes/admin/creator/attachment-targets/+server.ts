import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireFeatureAccess } from '#lib/server/featureAccess.ts';
import { requireAdmin, searchAdminCreatorAttachmentTargets } from '#lib/server/admin.ts';
import { requireBusinessId } from '#lib/server/tenant.ts';

export const GET: RequestHandler = async ({ locals, url }) => {
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) error(503, 'Database not configured.');

  const type = url.searchParams.get('type');
  if (type !== 'recipe' && type !== 'document') error(400, 'Choose a recipe or document.');
  requireFeatureAccess(locals, type === 'recipe' ? 'recipes' : 'documents');

  const category = url.searchParams.get('category')?.trim() ?? '';
  if (!category || category.length > 160) error(400, 'Choose a valid category.');

  const search = url.searchParams.get('q')?.trim().slice(0, 120) ?? '';
  const requestedPage = Number.parseInt(url.searchParams.get('page') ?? '1', 10);
  const result = await searchAdminCreatorAttachmentTargets(
    db,
    requireBusinessId(locals),
    type,
    category,
    search,
    requestedPage
  );

  return json(result, { headers: { 'Cache-Control': 'private, no-store' } });
};
