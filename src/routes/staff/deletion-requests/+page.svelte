<script lang="ts">
  import { DELETION_REVIEW_STATUSES } from '#lib/deletionRequests.ts';
  import type { PageData, ActionData } from './$types';
  export let data: PageData;
  export let form: ActionData;
  const label = (value: string) => Object.hasOwn(DELETION_REVIEW_STATUSES, value)
    ? DELETION_REVIEW_STATUSES[value as keyof typeof DELETION_REVIEW_STATUSES] : 'Other';
  const date = (value: number) => new Date(value * 1000).toLocaleString('en-US', { timeZone: 'America/Denver', timeZoneName: 'short' });
</script>

<svelte:head><title>Deletion Requests | Crimini Staff</title></svelte:head>
<header class="staff-business-context"><h2>Deletion Requests</h2>{#if data.detail}<a href="/staff/deletion-requests">All Requests</a>{/if}</header>
<p class="staff-note">Status changes do not delete data.</p>
{#if form?.error}<p class="staff-feedback error" role="alert">{form.error}</p>{/if}

{#if data.detail}
  <dl class="staff-summary">
    <div><dt>Request Type</dt><dd>{data.detail.request_scope === 'workspace' ? 'Business Workspace' : 'User Account'}</dd></div>
    <div><dt>Email Supplied</dt><dd>{data.detail.email}</dd></div>
    <div><dt>Workspace Supplied</dt><dd>{data.detail.workspace_name || 'Not supplied'}</dd></div>
    <div><dt>Signed-in Restaurant</dt><dd>{data.detail.business_name || 'No restaurant linked'}</dd></div>
    {#if data.detail.request_scope === 'workspace'}<div><dt>Requested Restaurant</dt><dd>{data.detail.lifecycle.requestedBusinessName || 'Not selected'}</dd></div>{/if}
    <div><dt>Received</dt><dd>{date(data.detail.created_at)}</dd></div>
    <div><dt>Last Reviewed</dt><dd>{data.detail.reviewed_at ? date(data.detail.reviewed_at) : 'Not reviewed'}</dd></div>
  </dl>
  <section class="staff-message">
    <h3>Verification &amp; Fulfillment</h3>
    <dl class="staff-summary">
      <div><dt>Identity Verified</dt><dd>{data.detail.lifecycle.verifiedAt ? date(data.detail.lifecycle.verifiedAt) : 'Not verified'}</dd></div>
      <div><dt>Account Deleted</dt><dd>{data.detail.lifecycle.fulfilledAt ? date(data.detail.lifecycle.fulfilledAt) : 'Not completed'}</dd></div>
      <div><dt>Confirmation Email</dt><dd>{data.detail.lifecycle.noticeStatus === 'accepted' ? 'Accepted by email provider' : data.detail.lifecycle.noticeStatus === 'failed' ? 'Send failed' : 'Not sent'}</dd></div>
    </dl>
    {#each data.detail.lifecycle.plan.blockers as blocker}<p class="staff-note">{blocker}</p>{/each}
    {#each data.detail.lifecycle.closures.items as closure (closure.id)}
      <section class="staff-message">
        <h3>{closure.business_name}</h3>
        {#if closure.status === 'closed'}
          <p class="staff-note">Restaurant closed.</p>
        {:else}
          <p class="staff-note">The owner requested closure. Store billing is separate.</p>
          <form method="POST" action={`?request=${encodeURIComponent(data.detail.id)}&/close_business`} class="staff-toolbar">
            <input type="hidden" name="review_revision" value={data.detail.review_revision} />
            <input type="hidden" name="closure_id" value={closure.id} />
            <label><input type="checkbox" name="records_ready" value="yes" required /> Support helped the employer obtain required records.</label>
            <label>Type CLOSE<input name="confirm" autocomplete="off" pattern="CLOSE" required /></label>
            <button type="submit">Close Restaurant</button>
          </form>
        {/if}
      </section>
    {/each}
    {#if data.detail.lifecycle.closures.after || data.detail.lifecycle.closures.next}
      <nav aria-label="Closure pages">
        {#if data.detail.lifecycle.closures.after}<a href={`?request=${encodeURIComponent(data.detail.id)}`}>First Page</a>{/if}
        {#if data.detail.lifecycle.closures.next}<a href={`?request=${encodeURIComponent(data.detail.id)}&closure_after=${encodeURIComponent(data.detail.lifecycle.closures.next)}`}>Next Page</a>{/if}
      </nav>
    {/if}
    {#if data.detail.lifecycle.plan.canFulfill}
      <p class="staff-note">Removes the global login and personal app data. Restaurant employment, business and audit records are retained.</p>
      <form method="POST" action={`?request=${encodeURIComponent(data.detail.id)}&/fulfill`} class="staff-toolbar">
        <input type="hidden" name="review_revision" value={data.detail.review_revision} />
        <label>Type DELETE<input name="confirm" autocomplete="off" required pattern="DELETE" /></label>
        <button type="submit">Delete Account</button>
      </form>
    {/if}
    {#if data.detail.lifecycle.fulfilledAt && data.detail.lifecycle.noticeStatus !== 'accepted'}
      <form method="POST" action={`?request=${encodeURIComponent(data.detail.id)}&/notice`} class="staff-toolbar"><button type="submit">Retry Confirmation Email</button></form>
    {/if}
  </section>
  {#if data.detail.lifecycle.verifiedAt && !data.detail.lifecycle.fulfilledAt}
    <section class="staff-message"><h3>Holds</h3>
      <p class="staff-note">{data.detail.request_scope === 'workspace' ? 'Restaurant holds pause report and history expiration until released.' : 'Account holds block account deletion.'}</p>
      {#each data.detail.lifecycle.plan.holds as hold (hold.id)}
        <form method="POST" action={`?request=${encodeURIComponent(data.detail.id)}&/hold`} class="staff-toolbar">
          <span>{hold.reason_code === 'legal' ? 'Legal Hold' : hold.reason_code === 'dispute' ? 'Dispute' : 'Retention Review'}</span>
          <input type="hidden" name="review_revision" value={data.detail.review_revision} />
          <input type="hidden" name="hold_id" value={hold.id} /><input type="hidden" name="hold_revision" value={hold.revision} />
          <button type="submit">Release Hold</button>
        </form>
      {:else}<p class="staff-note">No active holds.</p>{/each}
      <form method="POST" action={`?request=${encodeURIComponent(data.detail.id)}&/hold`} class="staff-toolbar">
        <input type="hidden" name="review_revision" value={data.detail.review_revision} />
        <label>Reason<select name="reason_code"><option value="retention_review">Retention Review</option><option value="legal">Legal Hold</option><option value="dispute">Dispute</option></select></label>
        <button type="submit">Place Hold</button>
      </form>
    </section>
  {/if}
  <section class="staff-message"><h3>Request Details</h3><p>{data.detail.details || 'None supplied.'}</p></section>
  <p class="staff-note">Confirm identity and workspace authority separately before any deletion. Supplied details are not verification.</p>
  {#if !data.detail.lifecycle.fulfilledAt}
  <form method="POST" action={`?request=${encodeURIComponent(data.detail.id)}&/review`} class="staff-toolbar">
    <input type="hidden" name="review_revision" value={data.detail.review_revision} />
    <label>Status<select name="status" value={data.detail.status}>
      {#if !Object.hasOwn(DELETION_REVIEW_STATUSES, data.detail.status)}<option value={data.detail.status} disabled>{label(data.detail.status)}</option>{/if}
      {#each Object.entries(DELETION_REVIEW_STATUSES).filter(([value]) => value !== 'fulfilled') as [value, text]}<option {value}>{text}</option>{/each}
    </select></label>
    <button type="submit">Save Review</button>
  </form>
  {/if}
{:else if data.queue}
  <form method="GET" class="staff-toolbar">
    <label>Status<select name="status" value={data.queue.status}>
      {#each Object.entries(DELETION_REVIEW_STATUSES) as [value, text]}<option {value}>{text}</option>{/each}
      <option value="all">All</option>
    </select></label><button type="submit">Apply</button>
  </form>
  <div class="staff-table-wrap"><table>
    <thead><tr><th scope="col">Received</th><th scope="col">Email</th><th scope="col">Workspace Supplied</th><th scope="col">Type</th><th scope="col">Status</th><th scope="col">Review</th></tr></thead>
    <tbody>{#each data.queue.requests as item (item.id)}<tr>
      <td>{date(item.created_at)}</td><td>{item.email}</td><td>{item.workspace_name || 'Not supplied'}</td>
      <td>{item.request_scope === 'workspace' ? 'Workspace' : 'Account'}</td><td>{label(item.status)}</td>
      <td><a href={`?request=${encodeURIComponent(item.id)}`} aria-label={`Review request from ${item.email}`}>Review</a></td>
    </tr>{:else}<tr><td colspan="6">No matching requests.</td></tr>{/each}</tbody>
  </table></div>
  {#if data.queue.next}<nav class="staff-pagination" aria-label="Request pages"><a href={`?status=${encodeURIComponent(data.queue.status)}`}>First Page</a><a href={`?status=${encodeURIComponent(data.queue.status)}&after=${encodeURIComponent(data.queue.next)}`}>Next Page</a></nav>{/if}
{/if}
