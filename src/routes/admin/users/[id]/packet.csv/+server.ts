import type { RequestHandler } from './$types';
import { readEmployeeHrPacket, hrRecordPageOffset } from '#lib/server/hrPacketRecords.ts';
import { csvEscape } from '#lib/server/csv.ts';

const headers = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' };
export const GET: RequestHandler = async ({ locals, params, url, request }) => {
  const packageId = url.searchParams.get('packet') ?? '', offset = hrRecordPageOffset(url.searchParams.get('page'));
  if (!packageId || packageId.length > 128 || offset === null) return new Response('Invalid packet.', { status: 400, headers });
  const result = await readEmployeeHrPacket(locals, request, params.id, packageId, undefined, offset, true);
  if (result.status !== 200) return new Response(result.status === 409 ? 'Record changed. Refresh and try again.' : 'HR record unavailable.',
    { status: result.status, headers });
  const { packet, corrections, activity } = result, p = packet.package!;
  const time = (value: number | null) => value ? new Date(value * 1000).toISOString() : '';
  const rows: unknown[][] = [['Record', 'Packet version', 'Title', 'Status', 'Recorded at (UTC)', 'Recorded by', 'File', 'File URL']];
  rows.push(['Packet', p.version, '', p.status, time(p.sent_at), p.created_by, '', '']);
  for (const item of packet.items) {
    rows.push(['Submission', p.version, item.title, item.status, time(item.submitted_at), item.signed_name, item.file_name, item.file_url]);
    if (item.source_file_url) rows.push(['Assigned form', p.version, item.title, '', '', '', item.source_file_name, item.source_file_url]);
  }
  const v = packet.i9Verification;
  if (v) {
    rows.push(['Employer I-9', p.version, 'Completed Form I-9', v.status, time(v.attested_at), v.verifier_name, v.completed_i9_file_name, v.completed_i9_file_url]);
    rows.push(['Examination', p.version, v.document_selection, v.examination_method, v.examined_at, v.verifier_title, '', '']);
    rows.push(['First day', p.version, '', '', v.employee_first_day, '', '', '']);
    for (const copy of v.document_copies) rows.push(['Retained copy', p.version, '', '', time(copy.uploaded_at), '', copy.file_name, copy.file_url]);
  }
  for (const prior of corrections.rows) rows.push(['Prior ' + prior.record_kind, p.version, prior.id, 'Replaced',
    time(prior.corrected_at), prior.corrected_by, '', prior.file_url]);
  for (const event of activity.rows) rows.push([event.packet_id ? 'Packet activity' : 'Employee access (packet unspecified)',
    p.version, event.action, event.id, time(event.created_at), event.actor_name
      ? `${event.actor_name} (${event.actor_user_id})` : event.actor_user_id, '', '']);
  if (corrections.hasMore || activity.hasMore) rows.push(['More history', p.version, 'Download the next page', '', '', '', '',
    `${url.pathname}?packet=${encodeURIComponent(packageId)}&page=${offset / 50 + 1}`]);
  // This is an index of records, not a replacement for the original signed files.
  return new Response('\uFEFF' + rows.map(row => row.map(csvEscape).join(',')).join('\r\n') + '\r\n', {
    headers: { ...headers, 'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="employee-packet-v${p.version}.csv"` }
  });
};
