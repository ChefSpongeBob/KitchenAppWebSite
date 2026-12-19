<script lang="ts">
  import { onMount } from 'svelte';
  import { deserialize } from '$app/forms';
  import { installSharedContentAgreement } from '#lib/client/sharedContentTerms.ts';
  import { isBrandingUploadForm, isDocumentReplacementForm, isSharedContentForm } from '#lib/sharedContentTerms.ts';

  export let userId: string | null | undefined;
  export let businessId: string | null | undefined;
  export let version: string | undefined;
  export let previouslyAccepted = false;

  let dialog: HTMLDialogElement;
  let accountKey = '';
  let accepted = false;
  let busy = false;
  let message = '';
  let pending: Promise<boolean> | null = null;
  let resolveDialog: ((accepted: boolean) => void) | null = null;
  let waitingForForm = false;
  let fallbackOpen = false;
  let previousFocus: HTMLElement | null = null;

  $: nextAccountKey = userId && version ? userId + ':' + version : '';
  $: if (nextAccountKey !== accountKey) {
    accountKey = nextAccountKey;
    accepted = previouslyAccepted;
  }
  $: if (previouslyAccepted) accepted = true;

  async function action(name: 'status' | 'accept', selectedBusiness: string) {
    const body = new URLSearchParams({ business_id: selectedBusiness });
    if (name === 'accept') {
      body.set('accepted', '1');
      body.set('version', version ?? '');
    }
    const response = await fetch('/terms?/' + name, {
      method: 'POST',
      headers: { 'x-sveltekit-action': 'true' },
      body
    });
    const result = deserialize(await response.text());
    if (result.type !== 'success') {
      return { accepted: false, error: result.type === 'failure'
        ? String(result.data?.error ?? 'Please try again.')
        : 'Please refresh and try again.' };
    }
    return { accepted: result.data?.accepted === true, error: '' };
  }

  async function requestAgreement() {
    if (!userId || !businessId || !version) return false;
    if (accepted) return true;
    if (pending) return pending;
    const selectedUser = userId;
    const selectedBusiness = businessId;
    const selectedVersion = version;
    pending = (async () => {
      message = '';
      try {
        const status = await action('status', selectedBusiness);
        if (selectedUser !== userId || selectedBusiness !== businessId || selectedVersion !== version) return false;
        if (status.accepted) {
          accepted = true;
          return true;
        }
        message = status.error;
      } catch {
        message = 'Unable to check your agreement. Please try again.';
      }
      if (!dialog?.isConnected) return false;
      previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (typeof dialog.showModal === 'function') {
        dialog.showModal();
      } else {
        fallbackOpen = true;
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        dialog.setAttribute('open', '');
        requestAnimationFrame(() => { if (fallbackOpen) dialog.querySelector<HTMLButtonElement>('button')?.focus(); });
      }
      return await new Promise<boolean>((resolve) => { resolveDialog = resolve; });
    })();
    try { return await pending; } finally { pending = null; }
  }

  function finish(result: boolean) {
    if (dialog?.hasAttribute('open')) {
      if (typeof dialog.close === 'function') dialog.close();
      else dialog.removeAttribute('open');
    }
    fallbackOpen = false;
    if (previousFocus?.isConnected) previousFocus.focus();
    previousFocus = null;
    const resolve = resolveDialog;
    resolveDialog = null;
    resolve?.(result);
  }

  function handleDialogKeydown(event: KeyboardEvent) {
    if (!fallbackOpen) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (!busy) finish(false);
      return;
    }
    if (event.key !== 'Tab') return;
    const elements = [...dialog.querySelectorAll<HTMLElement>('a[href], button:not([disabled])')];
    if (!elements.length) return;
    const first = elements[0], last = elements[elements.length - 1];
    if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
      event.preventDefault(); last.focus();
    } else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
      event.preventDefault(); first.focus();
    }
  }

  function resumeSubmission(form: HTMLFormElement, submitter: HTMLButtonElement | HTMLInputElement | null) {
    const original = submitter?.form === form && submitter.isConnected ? submitter : null;
    if (typeof form.requestSubmit === 'function') {
      if (original) form.requestSubmit(original);
      else form.requestSubmit();
      return;
    }
    const button = document.createElement('button');
    button.type = 'submit';
    button.hidden = true;
    for (const attribute of ['name', 'value', 'formaction', 'formenctype', 'formmethod', 'formnovalidate', 'formtarget']) {
      if (original?.hasAttribute(attribute)) button.setAttribute(attribute, original.getAttribute(attribute) ?? '');
    }
    form.appendChild(button);
    try { button.click(); } finally { button.remove(); }
  }

  async function agree() {
    if (busy || !businessId || !userId || !version) return;
    const selectedUser = userId;
    const selectedBusiness = businessId;
    const selectedVersion = version;
    busy = true;
    message = '';
    try {
      const result = await action('accept', selectedBusiness);
      if (selectedUser !== userId || selectedBusiness !== businessId || selectedVersion !== version) {
        message = 'Restaurant changed. Refresh this page before continuing.';
      } else if (result.accepted) {
        accepted = true;
        finish(true);
      } else {
        message = result.error || 'Your agreement could not be saved. Please try again.';
      }
    } catch {
      message = 'Your agreement could not be saved. Please try again.';
    } finally {
      busy = false;
    }
  }

  onMount(() => {
    const uninstall = installSharedContentAgreement(requestAgreement);
    const handleSubmit = (event: Event) => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement) || !userId || !businessId || accepted) return;
      const submitter = (event as SubmitEvent).submitter as HTMLButtonElement | HTMLInputElement | null;
      const method = submitter?.getAttribute('formmethod') ?? form.getAttribute('method') ?? 'GET';
      const target = submitter?.getAttribute('formaction') ?? form.getAttribute('action') ?? window.location.href;
      const url = new URL(target, window.location.href);
      if (url.origin !== window.location.origin) return;
      const logo = form.querySelector<HTMLInputElement>('input[type="file"][name="sidebar_logo"]');
      const document = form.querySelector<HTMLInputElement>('input[type="file"][name="file"]');
      if (!isSharedContentForm(url, method) &&
          !(isBrandingUploadForm(url, method) && Boolean(logo?.files?.length)) &&
          !(isDocumentReplacementForm(url, method) && Boolean(document?.files?.length))) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (waitingForForm) return;
      waitingForForm = true;
      const selectedUser = userId;
      const selectedBusiness = businessId;
      void requestAgreement().then((allowed) => {
        waitingForForm = false;
        if (!allowed || !form.isConnected || userId !== selectedUser || businessId !== selectedBusiness) return;
        resumeSubmission(form, submitter);
      }).catch(() => { waitingForForm = false; });
    };
    document.addEventListener('submit', handleSubmit, true);
    return () => {
      document.removeEventListener('submit', handleSubmit, true);
      uninstall();
      finish(false);
    };
  });
</script>

{#if fallbackOpen}<div class="terms-fallback-backdrop" aria-hidden="true"></div>{/if}
<dialog bind:this={dialog} class:fallback-dialog={fallbackOpen} aria-labelledby="shared-terms-title"
  on:cancel|preventDefault={() => { if (!busy) finish(false); }} on:keydown={handleDialogKeydown}>
  <div class="terms-dialog">
    <h2 id="shared-terms-title">Terms of Service</h2>
    <p>Please review and agree to the <a href="/terms" target="_blank" rel="noreferrer">Terms of Service</a> before sharing content.</p>
    {#if message}<p class="terms-error" role="alert">{message}</p>{/if}
    <div class="terms-actions">
      <button type="button" on:click={() => finish(false)} disabled={busy}>Cancel</button>
      <button type="button" class="confirm" on:click={agree} disabled={busy}>{busy ? 'Saving...' : 'Agree and continue'}</button>
    </div>
  </div>
</dialog>

<style>
  dialog { width: min(28rem, calc(100vw - 2rem)); padding: 0; color: var(--color-text); background: var(--color-surface); border: 1px solid var(--color-divider); border-radius: 0; }
  dialog::backdrop { background: rgba(0, 0, 0, 0.55); }
  .terms-fallback-backdrop { position: fixed; inset: 0; z-index: 20000; background: rgba(0, 0, 0, 0.55); }
  dialog.fallback-dialog[open] { display: block; position: fixed; z-index: 20001; top: 50%; left: 50%; margin: 0; transform: translate(-50%, -50%); }
  .terms-dialog { padding: 1.4rem; }
  h2 { margin: 0 0 0.7rem; font-size: 1.2rem; }
  p { margin: 0 0 1rem; line-height: 1.5; }
  a { color: inherit; text-underline-offset: 0.18rem; }
  .terms-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 1rem; }
  button { color: inherit; background: transparent; border: 0; border-bottom: 1px solid var(--color-divider); padding: 0.35rem 0; font: inherit; cursor: pointer; }
  button.confirm { font-weight: 700; border-bottom-color: currentColor; }
  button:disabled { cursor: wait; opacity: 0.55; }
  .terms-error { color: var(--color-danger, #a52626); }
</style>
