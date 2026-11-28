<script lang="ts">
  import OnboardingFormPreview from '#lib/components/ui/OnboardingFormPreview.svelte';
  import type { EmployeeOnboardingState } from '#lib/server/admin.ts';
  import type { listHrRevisions, loadHrRevision } from '#lib/server/hrRecordHistory.ts';
  import type { HrPacketActivity } from '#lib/server/hrPacketRecords.ts';
  export let packet: EmployeeOnboardingState;
  export let corrections: Awaited<ReturnType<typeof listHrRevisions>>;
  export let selected: Awaited<ReturnType<typeof loadHrRevision>> = null;
  export let employeeId: string;
  export let correctionPage = 0;
  export let activity: { rows: HrPacketActivity[]; hasMore: boolean };
  const label = (value: string) => value.replaceAll('_', ' ');
  const date = (value: number | null) => value ? new Date(value * 1000).toLocaleString() : '';
  const fields = (value: unknown): [string, string][] => {
    try {
      const parsed = typeof value === 'string' ? JSON.parse(value || '{}') : value;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? Object.entries(parsed).filter(([key, v]) => key !== 'protected_record' && typeof v === 'string' && v !== '') as [string, string][] : [];
    } catch { return []; }
  };
  $: record = selected?.snapshot.record as Record<string, unknown> | undefined;
  $: base = `/admin/users/${encodeURIComponent(employeeId)}?section=documents&packet=${encodeURIComponent(packet.package?.id ?? '')}`;
</script>

{#if packet.package}
  <section class="packet-record" aria-label="Packet record">
    <header>
      <h3>Packet {packet.package.version}</h3>
      <span>{label(packet.package.status)}</span>
      <a href={`/admin/users/${encodeURIComponent(employeeId)}/packet.csv?packet=${encodeURIComponent(packet.package.id)}`}>Download Summary</a>
    </header>
    <dl><dt>Sent</dt><dd>{date(packet.package.sent_at)}</dd>
      {#if packet.package.submitted_at}<dt>Submitted</dt><dd>{date(packet.package.submitted_at)}</dd>{/if}
      {#if packet.package.approved_at}<dt>Accepted</dt><dd>{date(packet.package.approved_at)}</dd>{/if}
    </dl>
    {#each packet.items as item}
      <details>
        <summary><strong>{item.title}</strong><span>{label(item.status)}</span></summary>
        {#if item.signed_name}<p>{item.signed_name} | {date(item.submitted_at)}</p>{/if}
        <dl>{#each fields(item.form_payload) as [key, value]}<dt>{label(key)}</dt><dd>{value}</dd>{/each}</dl>
        {#if item.source_file_url}<a href={item.source_file_url} target="_blank" rel="noopener">Assigned Form</a>{/if}
        {#if item.file_url}<OnboardingFormPreview src={item.file_url} title={item.title} fileName={item.file_name} label="Submitted record" />{/if}
      </details>
    {/each}
    {#if packet.i9Verification}
      {@const v = packet.i9Verification}
      <details>
        <summary><strong>Employer I-9 verification</strong><span>{label(v.status)}</span></summary>
        <dl><dt>Verifier</dt><dd>{v.verifier_name}{v.verifier_title ? `, ${v.verifier_title}` : ''}</dd>
          <dt>Examination</dt><dd>{v.examination_method} | {v.examined_at}</dd>
          <dt>Documents</dt><dd>{v.document_selection === 'list_a' ? 'List A' : 'List B + List C'}</dd>
          <dt>First day</dt><dd>{v.employee_first_day}</dd></dl>
        {#if v.completed_i9_file_url}<a href={v.completed_i9_file_url} target="_blank" rel="noopener">Completed Form I-9</a>{/if}
        {#each v.document_copies as copy}<p><a href={copy.file_url} target="_blank" rel="noopener">{copy.file_name}</a></p>{/each}
      </details>
    {/if}
    <details open={Boolean(selected)}>
      <summary><strong>Correction history</strong></summary>
      {#each corrections.rows as prior}
        <p><a href={`${base}&corrections_page=${correctionPage}&revision=${encodeURIComponent(prior.id)}`}>
          {prior.record_kind === 'i9' ? 'Employer I-9' : 'Submission'} | {date(prior.corrected_at)}
        </a></p>
      {:else}<p>No corrections.</p>{/each}
      {#if correctionPage > 0}<a href={`${base}&corrections_page=${correctionPage - 1}`}>Previous</a>{/if}
      {#if corrections.hasMore}<a href={`${base}&corrections_page=${correctionPage + 1}`}>Next</a>{/if}
      {#if selected && record}
        <section class="prior-record" aria-label="Prior submission">
          <h4>Prior submission</h4>
          <dl>{#each ['title', 'signed_name', 'status', 'verifier_name', 'verifier_title', 'employee_first_day', 'examined_at', 'document_selection'] as key}
            {#if typeof record[key] === 'string' && record[key]}<dt>{label(key)}</dt><dd>{String(record[key])}</dd>{/if}
          {/each}
          {#each fields(record.form_payload) as [key, value]}<dt>{label(key)}</dt><dd>{value}</dd>{/each}</dl>
          {#if selected.revision.file_url}<a href={selected.revision.file_url} target="_blank" rel="noopener">Original File</a>{/if}
          {#if selected.revision.source_file_url}<a href={selected.revision.source_file_url} target="_blank" rel="noopener">Assigned Form</a>{/if}
          {#if Array.isArray(record.document_copies)}
            {#each record.document_copies as copy}
              {#if typeof copy.file_url === 'string'}<p><a href={copy.file_url} target="_blank" rel="noopener">{String(copy.file_name || 'Retained copy')}</a></p>{/if}
            {/each}
          {/if}
        </section>
      {/if}
    </details>
    <details>
      <summary><strong>Activity</strong></summary>
      {#each activity.rows as event}<p>{label(event.action)} | {event.actor_name || event.actor_user_id || 'System'} | {date(event.created_at)}
        {#if !event.packet_id}<small>Employee access; packet unspecified</small>{/if}</p>
      {:else}<p>No activity.</p>{/each}
      {#if correctionPage > 0}<a href={`${base}&corrections_page=${correctionPage - 1}`}>Previous</a>{/if}
      {#if activity.hasMore}<a href={`${base}&corrections_page=${correctionPage + 1}`}>Next</a>{/if}
    </details>
  </section>
{/if}

<style>
  .packet-record { margin-block: 1rem; }
  header, summary { display: flex; align-items: center; flex-wrap: wrap; gap: .75rem; }
  header h3 { margin: 0; }
  header a { margin-left: auto; }
  details, .prior-record { padding-block: .85rem; border-top: 1px solid color-mix(in srgb, currentColor 16%, transparent); }
  summary { cursor: pointer; }
  summary span { margin-left: auto; text-transform: capitalize; }
  dl { display: grid; grid-template-columns: minmax(7rem, 1fr) minmax(0, 2fr); gap: .4rem 1rem; }
  dt { text-transform: capitalize; opacity: .7; }
  dd { margin: 0; overflow-wrap: anywhere; }
  a { margin-right: .75rem; }
  small { display: block; opacity: .7; }
</style>
