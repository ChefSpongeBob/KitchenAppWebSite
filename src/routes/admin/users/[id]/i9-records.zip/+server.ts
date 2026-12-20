import type { RequestHandler } from './$types';
import { readI9ActivityPage } from '#lib/server/i9Activity.ts';
import { createI9InspectionExport } from '#lib/server/i9Inspection.ts';

const headers = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' };
export const GET: RequestHandler = async ({ locals, request, params, url }) => {
  if (url.searchParams.has('activity')) {
    if (url.searchParams.has('document')) return new Response('Invalid request.', { status: 400, headers });
    const result = await readI9ActivityPage(locals, request, params.id, url.searchParams.get('activity') ?? '', true);
    if (result.status !== 200 || !result.archive) return new Response(result.status === 409
      ? 'The records or your access changed. Refresh and try again.' : 'I-9 activity unavailable.',
      { status: result.status === 200 ? 503 : result.status, headers });
    return new Response(new Uint8Array(result.archive).buffer, { headers: { ...headers, 'content-type': 'application/zip',
      'content-disposition': 'attachment; filename="i9-activity.zip"' } });
  }
  const result = await createI9InspectionExport(locals, request, params.id, url.searchParams.get('document'));
  if (result.status !== 200) return new Response(result.status === 413
    ? 'The archive is too large. Download individual I-9 files and retained copies from Packet records, or download I-9 activity separately.'
    : result.status === 409 ? 'The records or your access changed. Refresh and try again.' : 'I-9 records unavailable.',
    { status: result.status, headers });
  return new Response(new Uint8Array(result.archive).buffer, { headers: { ...headers, 'content-type': 'application/zip',
    'content-disposition': 'attachment; filename="i9-records.zip"' } });
};
