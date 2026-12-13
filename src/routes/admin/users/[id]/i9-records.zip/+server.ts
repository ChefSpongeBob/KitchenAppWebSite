import type { RequestHandler } from './$types';
import { createI9InspectionExport } from '#lib/server/i9Inspection.ts';

const headers = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' };
export const GET: RequestHandler = async ({ locals, request, params, url }) => {
  const result = await createI9InspectionExport(locals, request, params.id, url.searchParams.get('document'));
  if (result.status !== 200) return new Response(result.status === 413
    ? 'The archive is too large. Download individual I-9 records or contact support for the activity history.'
    : result.status === 409 ? 'The records or your access changed. Refresh and try again.' : 'I-9 records unavailable.',
    { status: result.status, headers });
  return new Response(new Uint8Array(result.archive).buffer, { headers: { ...headers, 'content-type': 'application/zip',
    'content-disposition': 'attachment; filename="i9-records.zip"' } });
};
