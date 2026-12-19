import { fail, type Actions } from '@sveltejs/kit';
import { LIABILITY_AGREEMENT_KEY, LIABILITY_AGREEMENT_VERSION, hasAcceptedCurrentTerms } from '#lib/server/legal.ts';

async function selectedAccount(locals: App.Locals, form: FormData) {
  const db = locals.DB;
  const userId = locals.userId;
  const businessId = locals.businessId;
  const sessionId = locals.sessionId;
  if (!db || !userId || !businessId || !sessionId) return null;
  if (String(form.get('business_id') ?? '') !== businessId) return null;
  return { db, userId, businessId, sessionId };
}

export const actions: Actions = {
  status: async ({ locals, request }) => {
    const account = await selectedAccount(locals, await request.formData());
    if (!account) return fail(409, { error: 'Restaurant changed. Refresh this page before continuing.' });
    try {
      return { accepted: await hasAcceptedCurrentTerms(account.db, account.userId) };
    } catch {
      return fail(503, { error: 'Terms are temporarily unavailable. Please try again.' });
    }
  },
  accept: async ({ locals, request }) => {
    const form = await request.formData();
    const account = await selectedAccount(locals, form);
    if (!account) return fail(409, { error: 'Restaurant changed. Refresh this page before continuing.' });
    if (form.get('accepted') !== '1' || form.get('version') !== LIABILITY_AGREEMENT_VERSION) {
      return fail(400, { error: 'Please refresh and review the current Terms of Service.' });
    }
    const now = Math.floor(Date.now() / 1000);
    try {
      await account.db.prepare(`INSERT OR IGNORE INTO legal_agreements
        (id, business_id, user_id, agreement_key, agreement_version, accepted_at, acceptance_source, created_at)
        SELECT ?, m.business_id, m.user_id, ?, ?, ?, 'shared_content', ?
        FROM business_users m JOIN users u ON u.id = m.user_id
        JOIN sessions s ON s.user_id = m.user_id AND s.id = ?
        WHERE m.business_id = ? AND m.user_id = ? AND COALESCE(m.is_active, 1) = 1
          AND COALESCE(u.is_active, 1) = 1 AND s.revoked_at IS NULL AND s.expires_at > ?`)
        .bind(crypto.randomUUID(), LIABILITY_AGREEMENT_KEY, LIABILITY_AGREEMENT_VERSION, now, now,
          account.sessionId, account.businessId, account.userId, now).run();
      if (!await hasAcceptedCurrentTerms(account.db, account.userId)) {
        return fail(409, { error: 'Your access changed. Refresh this page before continuing.' });
      }
      return { accepted: true };
    } catch {
      return fail(503, { error: 'Your agreement could not be saved. Please try again.' });
    }
  }
};
