<script lang="ts">
	import { enhance } from '$app/forms';
	import Layout from '#lib/components/ui/Layout.svelte';
  import type { PageData } from './$types';
  export let data: PageData;
  export let form: { error?: string; success?: boolean; email?: string; workspaceName?: string;
    requestId?: string; verificationSent?: boolean; verified?: boolean; closureRequested?: boolean; closureWithdrawn?: boolean } | null | undefined;
  let requestScope = 'user';
</script>

<svelte:head>
	<title>Account Deletion | Crimini</title>
	<meta
		name="description"
		content="Request deletion of a Crimini user account or an authorized business workspace."
	/>
  <meta name="robots" content="noindex" />
</svelte:head>

<Layout>
	<section class="legal-page">
		<p class="eyebrow">Crimini</p>
		<h1>Account Deletion</h1>
		<p class="updated">Updated November 28, 2026</p>

		<div class="legal-section intro-section">
			<h2>Delete An Account Or Workspace</h2>
			<p>
				Use this form to start deletion from the web. Signed-in users can also open <strong
					>Profile & Settings</strong
				> and choose Account Deletion.
			</p>
		</div>

    {#if data.hasRequest}
      <section class="legal-section">
        <h2>Confirm Request</h2>
        {#if form?.error}<p class="notice error" role="alert">{form.error}</p>{/if}
        {#if !data.account}
          <a href={data.loginPath}>Sign In to Continue</a>
        {:else if !data.verification}
          <p>This request is unavailable for the signed-in account.</p>
        {:else if data.verification.verified || form?.verified}
          <p>Identity verified. Your request is awaiting review.</p>
          {#if data.verification.scope === 'user' && !data.verification.fulfilled && (data.verification.closureBusinesses.items.length || data.verification.closureBusinesses.after)}
            <h3>Restaurants You Own</h3>
            {#each data.verification.closureBusinesses.items as restaurant (restaurant.id)}
              <section class="legal-section">
                <h4>{restaurant.name}</h4>
                {#if restaurant.closure_status === 'closed'}
                  <p>Closed.</p>
                {:else if restaurant.closure_status === 'requested'}
                  <p>Closure requested. Support will help you obtain records before closure.</p>
                  <form method="POST" class="request-form" use:enhance>
                    <input type="hidden" name="intent" value="withdraw_business_closure" />
                    <input type="hidden" name="request_id" value={data.verification.id} />
                    <input type="hidden" name="closure_id" value={restaurant.closure_id} />
                    <button type="submit">Withdraw Closure Request</button>
                  </form>
                {:else if restaurant.other_owner}
                  <p>Transfer ownership to keep this restaurant open.</p>
                  <a href="/ownership-transfer">Transfer Ownership</a>
                {:else}
                  <details>
                    <summary>Request Restaurant Closure</summary>
                    <p>Support will help you obtain records first. Restaurant access will end; cancel store billing separately.</p>
                    <form method="POST" class="request-form" use:enhance>
                      <input type="hidden" name="intent" value="request_business_closure" />
                      <input type="hidden" name="request_id" value={data.verification.id} />
                      <input type="hidden" name="business_id" value={restaurant.id} />
                      <input type="hidden" name="business_name" value={restaurant.name} />
                      <label><input type="checkbox" name="understand" value="yes" required /> I understand restaurant access will end.</label>
                      <label>Current Password<input type="password" name="password" autocomplete="current-password" required /></label>
                      <label>Type CLOSE<input name="confirm" autocomplete="off" pattern="CLOSE" required /></label>
                      <button type="submit">Request Closure</button>
                    </form>
                  </details>
                {/if}
              </section>
            {/each}
            {#if data.verification.closureBusinesses.after || data.verification.closureBusinesses.next}
              <nav aria-label="Restaurant pages">
                {#if data.verification.closureBusinesses.after}<a href={`/account-deletion?request=${encodeURIComponent(data.verification.id)}`}>First Page</a>{/if}
                {#if data.verification.closureBusinesses.next}<a href={`/account-deletion?request=${encodeURIComponent(data.verification.id)}&closure_after=${encodeURIComponent(data.verification.closureBusinesses.next)}`}>Next Page</a>{/if}
              </nav>
            {/if}
          {/if}
          {#if form?.closureRequested}<p role="status">Closure requested.</p>{/if}
          {#if form?.closureWithdrawn}<p role="status">Closure request withdrawn.</p>{/if}
        {:else}
          {#if data.verification.businessName}<h3>{data.verification.businessName}</h3>{/if}
          <p>{data.verification.scope === 'workspace' ? 'Restaurant deletion requires a separate retention review.' : 'Account deletion removes your login across all restaurants. Required employer records are retained.'}</p>
          {#if data.code}
            <form method="POST" class="request-form" use:enhance>
              <input type="hidden" name="intent" value="confirm" />
              <input type="hidden" name="request_id" value={data.verification.id} />
              <input type="hidden" name="code" value={data.code} />
              <label>Current Password<input type="password" name="password" autocomplete="current-password" required /></label>
              <button type="submit">Confirm Request</button>
            </form>
          {/if}
          <form method="POST" class="request-form" use:enhance>
            <input type="hidden" name="intent" value="send_verification" />
            <input type="hidden" name="request_id" value={data.verification.id} />
            <button type="submit">{data.code ? 'Send New Verification Email' : 'Send Verification Email'}</button>
          </form>
          {#if form?.verificationSent}<p role="status">Verification email sent.</p>{/if}
        {/if}
      </section>
    {:else}
		<form method="POST" class="request-form" use:enhance>
			{#if form?.success}
				<p class="notice success">Request received for review.</p>
        {#if form.verificationSent}<p role="status">Check your email to confirm the request.</p>{/if}
        {#if form.requestId}<a href={`/account-deletion?request=${encodeURIComponent(form.requestId)}`}>Verify Request</a>{/if}
			{:else if form?.error}
				<p class="notice error">{form.error}</p>
			{/if}

			<label>
				<span>Email</span>
				<input name="email" type="email" value={form?.email ?? data.account?.email ?? ''} autocomplete="email" required />
			</label>

			<label>
				<span>Workspace</span>
				<input
					name="workspace_name"
					value={form?.workspaceName ?? ''}
					autocomplete="organization"
				/>
			</label>

			<label>
				<span>Request Type</span>
				<select name="request_scope" bind:value={requestScope}>
					<option value="user">My user account</option>
					<option value="workspace">Entire business workspace</option>
				</select>
			</label>
      {#if requestScope === 'workspace' && data.account}
        <label><span>Restaurant</span><select name="business_id" required>
          <option value="">Choose Restaurant</option>
          {#each data.ownedBusinesses as business (business.id)}<option value={business.id}>{business.name}</option>{/each}
        </select></label>
      {/if}

			<label>
				<span>Details</span>
				<textarea
					name="details"
					rows="4"
					placeholder="Optional information that will help verify the request"
				></textarea>
			</label>

			<button type="submit">Submit Request</button>
		</form>
    {/if}

		<div class="legal-section">
			<h2>Verification And Timing</h2>
			<p>
				We may verify identity, account access, and authority before deletion. Only an authorized
				workspace owner may request deletion of an entire business workspace. Approved requests are
				normally completed within 30 days; we will notify the requester if law or technical recovery
				safeguards require more time.
			</p>
		</div>

		<div class="legal-section">
			<h2>What Gets Deleted</h2>
			<p>
				An approved user-account deletion removes the account, access credentials, sessions, and
				personal data Crimini is permitted to delete. Submitting a request does not itself delete data.
				It does not automatically delete a restaurant's records that
				the business controls or must lawfully retain.
			</p>
			<p>
				An approved full-workspace deletion applies to that workspace's restaurant memberships,
				schedules, lists, recipes, documents, onboarding records, reports, device assignments, and
				other tenant data where deletion is legally and operationally allowed.
			</p>
			<p>It does not delete shared accounts or records belonging to other restaurants.</p>
			<p>Deleting a user account removes that login across all restaurants. A minimal retired reference remains where needed to keep retained restaurant records connected; it cannot be used to sign in or reactivated. Owners can <a href="/ownership-transfer">transfer ownership</a> or request closure when no one will take over.</p>
		</div>

		<div class="legal-section">
			<h2>What May Be Retained</h2>
			<p>
				Limited billing, transaction, security, fraud-prevention, audit, tax, employment, or legal
				records may be retained when required or permitted. Retained data is restricted to the
				applicable purpose and deleted or de-identified when that purpose ends. Backup copies may
				remain until the normal backup cycle completes.
			</p>
      <p>Full restaurant deletion remains unavailable until applicable retention requirements and any legal holds have been reviewed. A review status of Closed is not confirmation of deletion.</p>
		</div>

		<div class="legal-section">
			<h2>Subscriptions Are Separate</h2>
			<p>
				Deleting an account does not automatically cancel an Apple App Store or Google Play
				subscription. Cancel recurring billing separately through
				<a href="https://apps.apple.com/account/subscriptions" target="_blank" rel="noreferrer"
					>Apple Subscriptions</a
				>
				or
				<a
					href="https://play.google.com/store/account/subscriptions"
					target="_blank"
					rel="noreferrer">Google Play Subscriptions</a
				>.
			</p>
		</div>

		<div class="legal-section">
			<h2>Contact</h2>
			<p>
				Send deletion questions to <a href="mailto:support@criminiops.com">support@criminiops.com</a
				>.
			</p>
		</div>
	</section>
</Layout>

<style>
	.legal-page {
		max-width: 780px;
		margin: 0 auto;
		padding: clamp(3rem, 8vw, 6rem) 0;
		color: #111214;
	}

	.eyebrow,
	.updated {
		margin: 0;
		color: rgba(17, 18, 20, 0.58);
		font-size: 0.78rem;
		letter-spacing: 0.12em;
		text-transform: uppercase;
	}

	h1 {
		margin: 0.35rem 0 0;
		font-family: Georgia, 'Times New Roman', serif;
		font-size: clamp(2.6rem, 8vw, 5.4rem);
		font-weight: 400;
		letter-spacing: -0.065em;
		line-height: 0.92;
	}

	.updated {
		margin-top: 1rem;
		padding-bottom: 1.2rem;
		border-bottom: 1px solid rgba(17, 18, 20, 0.16);
	}

	.legal-section {
		padding: 1.15rem 0;
		border-bottom: 1px solid rgba(17, 18, 20, 0.12);
	}

	.request-form {
		display: grid;
		gap: 0.78rem;
		margin: 1.3rem 0 0.65rem;
		padding-bottom: 1.2rem;
		border-bottom: 1px solid rgba(17, 18, 20, 0.16);
	}

	.intro-section {
		padding-bottom: 0;
		border-bottom: 0;
	}

	label {
		display: grid;
		gap: 0.35rem;
	}

	label span {
		font-size: 0.82rem;
		color: rgba(17, 18, 20, 0.62);
	}

	input,
	select,
	textarea {
		width: 100%;
		border: 1px solid rgba(17, 18, 20, 0.18);
		background: #fff;
		color: #111214;
		border-radius: 0;
		padding: 0.72rem 0.8rem;
		font: inherit;
	}

	button {
		width: fit-content;
		border: 1px solid #111214;
		background: #111214;
		color: #fff;
		border-radius: 0;
		padding: 0.75rem 1.1rem;
		font-weight: 700;
		cursor: pointer;
	}

	.notice {
		border-left: 3px solid #111214;
		padding: 0.7rem 0.85rem;
		background: rgba(17, 18, 20, 0.05);
		color: #111214;
	}

	.notice.error {
		border-left-color: #9f2f2f;
	}

	h2 {
		margin: 0 0 0.45rem;
		font-size: 1rem;
		letter-spacing: -0.02em;
	}

	p {
		margin: 0;
		color: rgba(17, 18, 20, 0.72);
		line-height: 1.65;
	}

	p + p {
		margin-top: 0.65rem;
	}

	a {
		color: #111214;
		text-underline-offset: 0.16rem;
	}
</style>
