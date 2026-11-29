import { fail, isHttpError, isRedirect, redirect } from '@sveltejs/kit';
import type { PageServerLoad, Actions } from './$types';
import { beginOwnershipTransfer, cancelOwnershipTransfer, loadOwnershipTransfer, loadOwnershipWorkspace, acceptOwnershipTransfer } from '#lib/server/ownershipTransfers.ts';
import { readTextForm } from '#lib/server/textForm.ts';
import { lifecycleActor } from '#lib/server/accountLifecycle.ts';
import { logOperationalError } from '#lib/server/observability.ts';

export const load: PageServerLoad = async ({ locals, url, setHeaders }) => {
  setHeaders({ 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer' });
  const loginPath = `/login?lifecycle=${encodeURIComponent(url.pathname + url.search)}`;
  if (!locals.userId || !locals.sessionId) return { signedIn: false, completed: false, loginPath, transfer: null, workspace: null, businesses: [], code: null };
  const actor = await lifecycleActor(locals), id = url.searchParams.get('transfer'), code = url.searchParams.get('code');
  const completed = url.searchParams.get('completed');
  if (completed) {
    const record = await actor.db.prepare(`SELECT id FROM business_ownership_transfers
      WHERE id = ? AND to_user_id = ? AND status = 'accepted'`).bind(completed, actor.userId).first();
    return { signedIn: true, completed: Boolean(record), loginPath, transfer: null, workspace: null, businesses: [], code: null };
  }
  if (id) {
    const { row } = await loadOwnershipTransfer(locals, id, code);
    return { signedIn: true, completed: false, loginPath, workspace: null, businesses: [], code,
      transfer: { id: row.id, businessName: row.business_name } };
  }
  const businessId = url.searchParams.get('business');
  if (businessId) return { signedIn: true, completed: false, loginPath, transfer: null, businesses: [], code: null,
    workspace: await loadOwnershipWorkspace(locals, businessId) };
  const businesses = (await actor.db.prepare(`SELECT b.id, b.name FROM businesses b JOIN business_users bu ON bu.business_id = b.id
    WHERE bu.user_id = ? AND bu.role = 'owner' AND COALESCE(bu.is_active, 1) = 1 ORDER BY b.name, b.id LIMIT 50`)
    .bind(actor.userId).all<{ id: string; name: string }>()).results;
  return { signedIn: true, completed: false, loginPath, transfer: null, workspace: null, businesses, code: null };
};
export const actions: Actions = {
  default: async ({ locals, request, url }) => {
    try {
      const input = await readTextForm(request), intent = input.get('intent');
      if (intent === 'begin') await beginOwnershipTransfer(locals, request, input, url.origin);
      else if (intent === 'cancel') await cancelOwnershipTransfer(locals, input);
      else if (intent === 'accept') {
        await acceptOwnershipTransfer(locals, request, input, url.origin);
        redirect(303, `/ownership-transfer?completed=${encodeURIComponent(String(input.get('transfer_id')))}`);
      } else return fail(400, { error: 'Choose a transfer action.' });
    } catch (err) {
      if (isRedirect(err)) throw err;
      if (isHttpError(err)) return fail(err.status, { error: err.body.message });
      logOperationalError({ event: 'ownership_transfer_failed', metadata: { phase: 'action' } });
      return fail(503, { error: 'The transfer could not be saved. Refresh and try again.' });
    }
    redirect(303, url.pathname + url.search);
  }
};
