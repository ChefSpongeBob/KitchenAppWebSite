import { fail, isHttpError, type Actions } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { lifecycleActor, deletionState, sendDeletionVerification, confirmDeletionRequest,
  listOwnedClosureBusinesses, requestAccountBusinessClosure, withdrawAccountBusinessClosure } from '#lib/server/accountLifecycle.ts';
import { dev } from '$app/env';
import { checkRateLimit, getRequestIpAddress, hashedAuditValue } from '#lib/server/security.ts';
import { normalizeFormText } from '#lib/server/inputSanitizer.ts';
import { sendAccountDeletionRequestEmail } from '#lib/server/email.ts';
import { logOperationalError, logOperationalEvent } from '#lib/server/observability.ts';
import { readTextForm } from '#lib/server/textForm.ts';

export const load: PageServerLoad = async ({ locals, url, setHeaders }) => {
  setHeaders({ 'referrer-policy': 'no-referrer', 'cache-control': 'private, no-store' });
  const loginPath = `/login?lifecycle=${encodeURIComponent(url.pathname + url.search)}`;
  const hasRequest = url.searchParams.has('request');
  if (!locals.userId || !locals.sessionId) return { account: null, verification: null, code: null, loginPath, hasRequest, ownedBusinesses: [] };
  const actor = await lifecycleActor(locals), id = url.searchParams.get('request');
  if (!id) return { account: { email: actor.email }, verification: null, code: null, loginPath, hasRequest,
    ownedBusinesses: (await actor.db.prepare(`SELECT b.id, b.name FROM businesses b JOIN business_users bu ON bu.business_id = b.id
      WHERE bu.user_id = ? AND bu.role = 'owner' AND COALESCE(bu.is_active, 1) = 1 ORDER BY b.name, b.id LIMIT 50`)
      .bind(actor.userId).all<{ id: string; name: string }>()).results };
  const row = await deletionState(actor.db, id);
  if (!row || row.email.toLowerCase() !== actor.email.toLowerCase() ||
    (row.requester_user_id && row.requester_user_id !== actor.userId))
    return { account: { email: actor.email }, verification: null, code: null, loginPath, hasRequest, ownedBusinesses: [] };
  const rawCode = url.searchParams.get('code');
  const business = row.requested_business_id ? await actor.db.prepare('SELECT name FROM businesses WHERE id = ?')
    .bind(row.requested_business_id).first<{ name: string }>() : null;
  const verified = Boolean(row.verified_user_id === actor.userId && row.identity_verified_at && row.identity_verified_at > Math.floor(Date.now()/1000)-86400);
  const closureBusinesses = verified && row.request_scope === 'user' && !row.fulfilled_at
    ? await listOwnedClosureBusinesses(actor.db, row.id, actor.userId, url.searchParams.get('closure_after'))
    : { items: [], after: null, next: null };
  return { account: { email: actor.email }, loginPath, hasRequest, ownedBusinesses: [], code: rawCode && /^[a-f0-9]{64}$/.test(rawCode) ? rawCode : null,
    verification: { id: row.id, scope: row.request_scope, businessName: business?.name ?? null,
      verified, fulfilled: Boolean(row.fulfilled_at), closureBusinesses } };
};

export const actions: Actions = {
	default: async ({ request, locals, url, getClientAddress }) => {
		let email = '';
		let workspaceName = '';
		let phase = 'read';

		try {
			const db = locals.DB;
			const formData = await readTextForm(request);
      const intent = formData.get('intent');
      if (intent === 'send_verification') {
        await sendDeletionVerification(locals, String(formData.get('request_id') ?? ''), url.origin);
        return { verificationSent: true };
      }
      if (intent === 'confirm') {
        await confirmDeletionRequest(locals, request, formData);
        return { verified: true };
      }
      if (intent === 'request_business_closure') {
        await requestAccountBusinessClosure(locals, request, formData);
        return { closureRequested: true };
      }
      if (intent === 'withdraw_business_closure') {
        await withdrawAccountBusinessClosure(locals, formData);
        return { closureWithdrawn: true };
      }
      if (intent !== null && intent !== 'request_deletion') return fail(400, { error: 'Choose a request action.' });
			email = normalizeFormText(formData, 'email', { maxLength: 180 }).toLowerCase();
			workspaceName = normalizeFormText(formData, 'workspace_name', { maxLength: 160 });
			const requestScope = String(formData.get('request_scope') ?? 'user').trim();
			const details = normalizeFormText(formData, 'details', { maxLength: 1000, multiline: true });

			if (!db) return fail(503, { error: 'Deletion requests are temporarily unavailable.', email, workspaceName });
			if (!email || !email.includes('@')) {
				return fail(400, { error: 'Enter a valid email.', email, workspaceName });
			}
			if (requestScope !== 'user' && requestScope !== 'workspace') {
				return fail(400, { error: 'Choose a deletion request type.', email, workspaceName });
			}
      let requestedBusinessId: string | null = null;
      if (requestScope === 'workspace' && locals.userId && locals.sessionId) {
        const selected = formData.get('business_id');
        if (typeof selected !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(selected) || !await db.prepare(`SELECT 1 FROM business_users
          WHERE business_id = ? AND user_id = ? AND role = 'owner' AND COALESCE(is_active, 1) = 1`)
          .bind(selected, locals.userId).first()) return fail(400, { error: 'Choose a restaurant you own.', email, workspaceName });
        requestedBusinessId = selected;
      }

			const ipAddress = getRequestIpAddress(request, getClientAddress);
			phase = 'rate_limit';
			let limit = { allowed: true, retryAfterSeconds: 0 };
			try {
				limit = await checkRateLimit(db, {
					action: 'account_deletion_request',
					identifier: `${ipAddress}:${email}`,
					limit: 4,
					windowSeconds: 60 * 60,
					blockSeconds: 60 * 60
				});
			} catch (error) {
				if (!dev) throw error;
				logOperationalEvent({ level: 'warn', event: 'account_deletion_rate_limit_unavailable', request,
					route: '/account-deletion', metadata: { phase: 'rate_limit' } });
			}
			if (!limit.allowed) {
				return fail(429, { error: 'Too many requests. Try again later.', email, workspaceName });
			}

			const now = Math.floor(Date.now() / 1000);
			const requestId = crypto.randomUUID();
			phase = 'save';
			await db
				.prepare(
					`
				INSERT INTO account_deletion_requests (
					id,
					email,
					workspace_name,
					request_scope,
					details,
					status,
					requester_user_id,
					requester_business_id,
          requested_business_id,
					ip_hash,
					user_agent_hash,
					created_at,
					updated_at
				)
				VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)
				`
				)
				.bind(
					requestId,
					email,
					workspaceName || null,
					requestScope,
					details || null,
					locals.userId ?? null,
					locals.businessId ?? null,
          requestedBusinessId,
					await hashedAuditValue(ipAddress),
					await hashedAuditValue(request.headers.get('user-agent')),
					now,
					now
				)
				.run();

			// The request is durable; a receipt outage must not ask the person to submit it again.
			let verificationSent = false;
			try {
        const account = locals.userId && locals.sessionId ? await db.prepare('SELECT email FROM users WHERE id = ?')
          .bind(locals.userId).first<{ email: string }>() : null;
        if (account?.email.toLowerCase() === email && (requestScope === 'user' || requestedBusinessId)) {
          await sendDeletionVerification(locals, requestId, url.origin);
          verificationSent = true;
        } else {
          const emailResult = await sendAccountDeletionRequestEmail({
            env: locals.env, origin: url.origin, userEmail: email, workspaceName, requestScope, requestId
          });
          if (!emailResult.sent) throw new Error('Receipt unavailable.');
        }
			} catch {
				logOperationalEvent({ level: 'warn', event: 'account_deletion_receipt_unavailable', request,
					route: '/account-deletion', metadata: { phase: 'notification' } });
			}

			return { success: true, requestId, verificationSent };
		} catch (error) {
			if (isHttpError(error)) return fail(error.status, { error: error.body.message, email, workspaceName });
			logOperationalError({ event: 'account_deletion_request_failed', request,
				route: '/account-deletion', status: 503, metadata: { phase } });
			return fail(503, {
				error: dev ? 'Local deletion request failed. Check the dev server log.' : 'Deletion requests are temporarily unavailable.',
				email,
				workspaceName
			});
		}
	}
};
