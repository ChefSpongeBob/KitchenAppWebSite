import { json, type RequestHandler } from '@sveltejs/kit';
import {
	findStoreEntitlementForLifecycle,
	refreshBusinessBillingState,
	updateStoreEntitlementLifecycle
} from '#lib/server/storeBilling.ts';
import { verifyStorePurchase } from '#lib/server/storeVerification.ts';
import { bearerTokenFromRequest, constantTimeTokenEqual } from '#lib/server/requestTokens.ts';

function base64UrlDecodeJson<T>(input: string): T {
	const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
	const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
	return JSON.parse(atob(padded)) as T;
}

function authorized(request: Request, env: App.RuntimeEnv | undefined) {
	const token = env?.BILLING_WEBHOOK_TOKEN?.trim();
	if (!token) return false;

	const bearer = bearerTokenFromRequest(request);
	if (constantTimeTokenEqual(token, bearer)) return true;

	const url = new URL(request.url);
	return constantTimeTokenEqual(token, url.searchParams.get('token'));
}

function decodeNotificationId(signedPayload: string) {
	try {
		const decoded = base64UrlDecodeJson<{
			notificationUUID?: string;
			notificationType?: string;
			subtype?: string;
			data?: { signedTransactionInfo?: string; signedRenewalInfo?: string };
		}>(signedPayload.split('.')[1]);
		return {
			eventId: decoded.notificationUUID ?? crypto.randomUUID(),
			eventType: decoded.notificationType ?? 'app_store_notification',
			subtype: decoded.subtype ?? null,
			data: decoded.data ?? null
		};
	} catch {
		return {
			eventId: crypto.randomUUID(),
			eventType: 'app_store_notification',
			subtype: null,
			data: null
		};
	}
}

function decodeTransaction(signedTransactionInfo: string | undefined) {
	if (!signedTransactionInfo) return null;
	try {
		return base64UrlDecodeJson<{
			productId?: string;
			expiresDate?: number;
			purchaseDate?: number;
			transactionId?: string;
			originalTransactionId?: string;
			revocationDate?: number;
		}>(signedTransactionInfo.split('.')[1]);
	} catch {
		return null;
	}
}

async function markWebhook(
	db: App.RuntimeEnv['DB'],
	store: 'app_store',
	eventId: string,
	status: 'processed' | 'failed' | 'ignored'
) {
	await db
		.prepare(
			`
      UPDATE store_webhook_events
      SET processed_status = ?,
          processed_at = ?
      WHERE store = ?
        AND event_id = ?
    `
		)
		.bind(status, Math.floor(Date.now() / 1000), store, eventId)
		.run();
}

export const POST: RequestHandler = async ({ request, locals }) => {
	if (!authorized(request, locals.env)) {
		return json({ ok: false, error: 'Unauthorized.' }, { status: 401 });
	}

	const db = locals.DB ?? locals.env.DB;
	if (!db) return json({ ok: false, error: 'Database unavailable.' }, { status: 503 });

	const body = (await request.json().catch(() => ({}))) as { signedPayload?: string };
	const signedPayload = String(body.signedPayload ?? '');
	const notification = decodeNotificationId(signedPayload);
	const now = Math.floor(Date.now() / 1000);

	await db
		.prepare(
			`
      INSERT INTO store_webhook_events (
        id,
        store,
        event_id,
        event_type,
        processed_status,
        raw_payload_json,
        created_at
      )
      VALUES (?, 'app_store', ?, ?, 'pending', ?, ?)
      ON CONFLICT(store, event_id) DO UPDATE SET
        raw_payload_json = excluded.raw_payload_json
    `
		)
		.bind(crypto.randomUUID(), notification.eventId, notification.eventType, JSON.stringify(body), now)
		.run();

	const transaction = decodeTransaction(notification.data?.signedTransactionInfo);
	if (!transaction?.productId) {
		await markWebhook(db, 'app_store', notification.eventId, 'ignored');
		return json({ ok: true, status: 'ignored' });
	}

	const entitlement = await findStoreEntitlementForLifecycle(db, {
		store: 'app_store',
		productId: transaction.productId,
		originalTransactionId: transaction.originalTransactionId ?? null,
		transactionId: transaction.transactionId ?? null
	});
	if (!entitlement) {
		await markWebhook(db, 'app_store', notification.eventId, 'failed');
		return json({ ok: true, status: 'unmatched' }, { status: 202 });
	}

	const verification = await verifyStorePurchase(locals.env ?? ({ DB: db } as App.RuntimeEnv), {
		store: 'app_store',
		productId: transaction.productId,
		originalTransactionId: transaction.originalTransactionId ?? null,
		transactionId: transaction.transactionId ?? null
	});
	if (
		!verification.configured ||
		verification.status === 'pending' ||
		verification.productId !== transaction.productId
	) {
		await markWebhook(db, 'app_store', notification.eventId, 'failed');
		return json({ ok: true, status: 'verification_pending' }, { status: 503 });
	}

	await updateStoreEntitlementLifecycle(db, {
		entitlementId: entitlement.id,
		status: verification.status,
		currentPeriodStart: verification.currentPeriodStart ?? null,
		currentPeriodEnd: verification.currentPeriodEnd ?? null,
		expiresAt: verification.currentPeriodEnd ?? null,
		autoRenewing: verification.autoRenewing ?? null,
		originalTransactionId: transaction.originalTransactionId ?? null,
		transactionId: transaction.transactionId ?? null,
		rawPayload: { notification, transaction, verification: verification.rawPayload ?? null }
	});
	await refreshBusinessBillingState(db, entitlement.business_id);
	await markWebhook(db, 'app_store', notification.eventId, 'processed');

	return json({ ok: true, status: 'processed' });
};
