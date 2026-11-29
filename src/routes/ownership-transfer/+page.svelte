<script lang="ts">
  import { enhance } from '$app/forms';
  import Layout from '#lib/components/ui/Layout.svelte';
  import type { PageData, ActionData } from './$types';
  export let data: PageData;
  export let form: ActionData;
</script>
<svelte:head><title>Ownership Transfer | Crimini</title><meta name="robots" content="noindex" /></svelte:head>
<Layout>
  <section class="ownership-page">
    <header><h1>Ownership Transfer</h1></header>
    {#if form?.error}<p role="alert">{form.error}</p>{/if}
    {#if data.completed}
      <p role="status">Ownership updated. The previous owner is now a manager.</p><a href="/app">Open Dashboard</a>
    {:else if !data.signedIn}
      <a href={data.loginPath}>Sign In to Continue</a>
    {:else if data.transfer}
      <h2>{data.transfer.businessName}</h2>
      <p>Accept owner access for this restaurant. The previous owner will become a manager. Store purchases are not reassigned.</p>
      <form method="POST" use:enhance>
        <input type="hidden" name="intent" value="accept" /><input type="hidden" name="transfer_id" value={data.transfer.id} />
        <input type="hidden" name="code" value={data.code} />
        <label>Current Password<input name="password" type="password" autocomplete="current-password" required /></label>
        <label>Type ACCEPT<input name="confirm" autocomplete="off" pattern="ACCEPT" required /></label>
        <button type="submit">Accept Ownership</button>
      </form>
    {:else if data.workspace}
      <h2>{data.workspace.business.name}</h2>
      {#if data.workspace.pending}
        <p>Awaiting the new owner's confirmation.</p>
        <form method="POST" use:enhance>
          <input type="hidden" name="intent" value="cancel" />
          <input type="hidden" name="transfer_id" value={data.workspace.pending.id} /><input type="hidden" name="revision" value={data.workspace.pending.revision} />
          <button type="submit">Cancel Transfer</button>
        </form>
      {:else}
        <p>The new owner must already be an active member of this restaurant. After they confirm, you will become a manager. Store purchases are not reassigned.</p>
        <form method="POST" use:enhance>
          <input type="hidden" name="intent" value="begin" /><input type="hidden" name="business_id" value={data.workspace.business.id} />
          <label>New Owner Email<input name="email" type="email" autocomplete="off" required /></label>
          <label>Current Password<input name="password" type="password" autocomplete="current-password" required /></label>
          <button type="submit">Request Transfer</button>
        </form>
      {/if}
    {:else}
      {#each data.businesses as business (business.id)}<a class="business-link" href={`?business=${encodeURIComponent(business.id)}`}>{business.name}</a>
      {:else}<p>No owner memberships.</p>{/each}
    {/if}
  </section>
</Layout>
<style>
  .ownership-page { max-width: 42rem; margin: 0 auto; padding: 3rem 0; color: var(--color-text); }
  header, .business-link { display: block; padding: 0.8rem 0; border-bottom: 1px solid var(--color-divider); }
  h1 { margin: 0; font-size: clamp(1.6rem, 5vw, 2.3rem); }
  h2 { font-size: 1.1rem; margin-top: 1.4rem; }
  p { line-height: 1.6; }
  form { display: grid; gap: 1rem; margin-top: 1.5rem; }
  label { display: grid; gap: 0.4rem; }
  input { width: 100%; min-width: 0; box-sizing: border-box; }
  button { justify-self: start; }
</style>
