import type { BillingStore } from '#lib/server/storeBilling.ts';

export type StoreVerificationResult = {
	configured: boolean;
	verified: boolean;
	status: 'active' | 'pending' | 'expired' | 'canceled' | 'grace_period' | 'past_due';
	productId?: string;
	currentPeriodStart?: number | null;
	currentPeriodEnd?: number | null;
	autoRenewing?: boolean;
	rawPayload?: unknown;
	error?: string;
};

type Env = App.RuntimeEnv;

function base64UrlEncode(input: string | ArrayBuffer) {
	const bytes =
		typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input);
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecodeJson<T>(input: string): T {
	const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
	const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
	return JSON.parse(atob(padded)) as T;
}

function pemToArrayBuffer(pem: string) {
	const body = pem
		.replace(/-----BEGIN [^-]+-----/g, '')
		.replace(/-----END [^-]+-----/g, '')
		.replace(/\s+/g, '');
	const binary = atob(body);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
	return bytes.buffer;
}

async function signJwt(
	header: Record<string, unknown>,
	payload: Record<string, unknown>,
	keyData: ArrayBuffer,
	algorithm: 'ES256' | 'RS256'
) {
	const encodedHeader = base64UrlEncode(JSON.stringify(header));
	const encodedPayload = base64UrlEncode(JSON.stringify(payload));
	const signingInput = `${encodedHeader}.${encodedPayload}`;
	const key =
		algorithm === 'ES256'
			? await crypto.subtle.importKey(
					'pkcs8',
					keyData,
					{ name: 'ECDSA', namedCurve: 'P-256' },
					false,
					['sign']
				)
			: await crypto.subtle.importKey(
					'pkcs8',
					keyData,
					{ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
					false,
					['sign']
				);
	const signature = await crypto.subtle.sign(
		algorithm === 'ES256' ? { name: 'ECDSA', hash: 'SHA-256' } : 'RSASSA-PKCS1-v1_5',
		key,
		new TextEncoder().encode(signingInput)
	);
	return `${signingInput}.${base64UrlEncode(signature)}`;
}

function hasAppleConfig(env: Env) {
	return Boolean(
		env.APP_STORE_BUNDLE_ID?.trim() &&
			env.APP_STORE_ISSUER_ID?.trim() &&
			env.APP_STORE_KEY_ID?.trim() &&
			env.APP_STORE_PRIVATE_KEY?.trim()
	);
}

function hasGoogleConfig(env: Env) {
	return Boolean(env.GOOGLE_PLAY_PACKAGE_NAME?.trim() && env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON?.trim());
}

export function isStoreVerificationConfigured(env: Env, store: BillingStore) {
	return store === 'app_store' ? hasAppleConfig(env) : hasGoogleConfig(env);
}

async function appleToken(env: Env) {
	const now = Math.floor(Date.now() / 1000);
	return signJwt(
		{
			alg: 'ES256',
			kid: env.APP_STORE_KEY_ID,
			typ: 'JWT'
		},
		{
			iss: env.APP_STORE_ISSUER_ID,
			iat: now,
			exp: now + 900,
			aud: 'appstoreconnect-v1',
			bid: env.APP_STORE_BUNDLE_ID
		},
		pemToArrayBuffer(env.APP_STORE_PRIVATE_KEY ?? ''),
		'ES256'
	);
}

async function verifyApplePurchase(
	env: Env,
	args: { productId: string; originalTransactionId?: string | null; transactionId?: string | null }
): Promise<StoreVerificationResult> {
	if (!hasAppleConfig(env)) return { configured: false, verified: false, status: 'pending' };
	const transactionId = args.transactionId || args.originalTransactionId;
	if (!transactionId) {
		return { configured: true, verified: false, status: 'pending', error: 'Missing transaction id.' };
	}

	const sandbox = String(env.APP_STORE_ENVIRONMENT ?? '').toLowerCase() === 'sandbox';
	const baseUrl = sandbox ? 'https://api.storekit-sandbox.apple.com' : 'https://api.storekit.apple.com';
	const response = await fetch(`${baseUrl}/inApps/v1/subscriptions/${encodeURIComponent(transactionId)}`, {
		headers: { authorization: `Bearer ${await appleToken(env)}` }
	});
	const payload = (await response.json().catch(() => ({}))) as {
		bundleId?: string;
		environment?: string;
		data?: Array<{
			lastTransactions?: Array<{
				originalTransactionId?: string;
				status?: number;
				signedTransactionInfo?: string;
				signedRenewalInfo?: string;
			}>;
		}>;
		errorCode?: number;
		errorMessage?: string;
	};

	if (!response.ok) {
		return {
			configured: true,
			verified: false,
			status: 'pending',
			rawPayload: payload,
			error: payload.errorMessage ?? 'Apple verification failed.'
		};
	}

	const expectedEnvironment = sandbox ? 'sandbox' : 'production';
	if (
		payload.bundleId !== env.APP_STORE_BUNDLE_ID ||
		String(payload.environment ?? '').toLowerCase() !== expectedEnvironment
	) {
		return {
			configured: true,
			verified: false,
			status: 'pending',
			rawPayload: payload,
			error: 'Apple subscription response did not match the configured app environment.'
		};
	}

	const lastTransactions = (payload.data ?? []).flatMap((group) => group.lastTransactions ?? []);
	const record = lastTransactions.find((item) => {
		if (args.originalTransactionId) return item.originalTransactionId === args.originalTransactionId;
		if (!item.signedTransactionInfo) return false;
		try {
			const transaction = base64UrlDecodeJson<{ transactionId?: string; originalTransactionId?: string }>(
				item.signedTransactionInfo.split('.')[1]
			);
			return transaction.transactionId === transactionId || transaction.originalTransactionId === transactionId;
		} catch {
			return false;
		}
	});
	if (!record?.signedTransactionInfo || !Number.isInteger(record.status) || record.status! < 1 || record.status! > 5) {
		return {
			configured: true,
			verified: false,
			status: 'pending',
			rawPayload: payload,
			error: 'Apple did not return a matching subscription status.'
		};
	}

	let transaction: {
		productId?: string;
		expiresDate?: number;
		purchaseDate?: number;
		transactionId?: string;
		originalTransactionId?: string;
	};
	let renewal: { autoRenewStatus?: number } = {};
	try {
		transaction = base64UrlDecodeJson(record.signedTransactionInfo.split('.')[1]);
		if (record.signedRenewalInfo) renewal = base64UrlDecodeJson(record.signedRenewalInfo.split('.')[1]);
	} catch {
		return {
			configured: true,
			verified: false,
			status: 'pending',
			rawPayload: payload,
			error: 'Apple returned unreadable subscription data.'
		};
	}
	if (
		transaction.productId !== args.productId ||
		transaction.originalTransactionId !== record.originalTransactionId ||
		(args.originalTransactionId && transaction.originalTransactionId !== args.originalTransactionId)
	) {
		return {
			configured: true,
			verified: false,
			status: 'pending',
			productId: transaction.productId,
			rawPayload: payload,
			error: 'Apple subscription identity did not match the requested purchase.'
		};
	}

	const expiresAt = transaction.expiresDate ? Math.floor(Number(transaction.expiresDate) / 1000) : null;
	const status =
		record.status === 1
			? 'active'
			: record.status === 2
				? 'expired'
				: record.status === 3
					? 'past_due'
					: record.status === 4
						? 'grace_period'
						: 'canceled';

	return {
		configured: true,
		verified: status === 'active' || status === 'grace_period',
		status,
		productId: transaction.productId,
		currentPeriodStart: transaction.purchaseDate ? Math.floor(Number(transaction.purchaseDate) / 1000) : null,
		currentPeriodEnd: expiresAt,
		autoRenewing: typeof renewal.autoRenewStatus === 'number' ? renewal.autoRenewStatus === 1 : undefined,
		rawPayload: { apple: payload, transaction, renewal }
	};
}

async function googleAccessToken(env: Env) {
	const serviceAccount = JSON.parse(env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON ?? '{}') as {
		client_email?: string;
		private_key?: string;
		token_uri?: string;
	};
	const now = Math.floor(Date.now() / 1000);
	const jwt = await signJwt(
		{ alg: 'RS256', typ: 'JWT' },
		{
			iss: serviceAccount.client_email,
			scope: 'https://www.googleapis.com/auth/androidpublisher',
			aud: serviceAccount.token_uri ?? 'https://oauth2.googleapis.com/token',
			iat: now,
			exp: now + 3600
		},
		pemToArrayBuffer(serviceAccount.private_key ?? ''),
		'RS256'
	);

	const response = await fetch(serviceAccount.token_uri ?? 'https://oauth2.googleapis.com/token', {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({
			grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
			assertion: jwt
		})
	});
	const payload = (await response.json()) as { access_token?: string; error_description?: string };
	if (!response.ok || !payload.access_token) {
		throw new Error(payload.error_description ?? 'Google auth failed.');
	}
	return payload.access_token;
}

async function acknowledgeGoogleSubscription(
	env: Env,
	accessToken: string,
	productId: string,
	purchaseToken: string
) {
	const packageName = encodeURIComponent(env.GOOGLE_PLAY_PACKAGE_NAME ?? '');
	const subscriptionId = encodeURIComponent(productId);
	const token = encodeURIComponent(purchaseToken);
	await fetch(
		`https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${packageName}/purchases/subscriptions/${subscriptionId}/tokens/${token}:acknowledge`,
		{
			method: 'POST',
			headers: {
				authorization: `Bearer ${accessToken}`,
				'content-type': 'application/json'
			},
			body: JSON.stringify({})
		}
	).catch(() => undefined);
}

async function verifyGooglePurchase(
	env: Env,
	args: { productId: string; purchaseToken?: string | null }
): Promise<StoreVerificationResult> {
	if (!hasGoogleConfig(env)) return { configured: false, verified: false, status: 'pending' };
	if (!args.purchaseToken) {
		return { configured: true, verified: false, status: 'pending', error: 'Missing purchase token.' };
	}

	const accessToken = await googleAccessToken(env);
	const packageName = encodeURIComponent(env.GOOGLE_PLAY_PACKAGE_NAME ?? '');
	const token = encodeURIComponent(args.purchaseToken);
	const response = await fetch(
		`https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${packageName}/purchases/subscriptionsv2/tokens/${token}`,
		{ headers: { authorization: `Bearer ${accessToken}` } }
	);
	const payload = (await response.json().catch(() => ({}))) as {
		subscriptionState?: string;
		lineItems?: Array<{
			productId?: string;
			expiryTime?: string;
			startTime?: string;
			autoRenewingPlan?: { autoRenewEnabled?: boolean };
		}>;
		error?: { message?: string };
	};

	if (!response.ok) {
		return {
			configured: true,
			verified: false,
			status: 'pending',
			rawPayload: payload,
			error: payload.error?.message ?? 'Google verification failed.'
		};
	}

	const lineItem = payload.lineItems?.find((item) => item.productId === args.productId);
	if (!lineItem) {
		return {
			configured: true,
			verified: false,
			status: 'pending',
			productId: payload.lineItems?.[0]?.productId,
			rawPayload: payload,
			error: 'Google subscription product did not match the requested purchase.'
		};
	}
	const state = payload.subscriptionState ?? '';
	const startMilliseconds = lineItem.startTime ? Date.parse(lineItem.startTime) : Number.NaN;
	const currentPeriodStart = Number.isFinite(startMilliseconds) ? Math.floor(startMilliseconds / 1000) : null;
	const expiryMilliseconds = lineItem.expiryTime ? Date.parse(lineItem.expiryTime) : Number.NaN;
	const expiresAt = Number.isFinite(expiryMilliseconds) ? Math.floor(expiryMilliseconds / 1000) : null;
	const now = Math.floor(Date.now() / 1000);
	const active =
		state === 'SUBSCRIPTION_STATE_ACTIVE' ||
		(state === 'SUBSCRIPTION_STATE_CANCELED' && expiresAt !== null && expiresAt > now);
	const grace = state === 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD';
	const hold = state === 'SUBSCRIPTION_STATE_ON_HOLD';

	if (active || grace) {
		await acknowledgeGoogleSubscription(env, accessToken, args.productId, args.purchaseToken);
	}

	return {
		configured: true,
		verified: lineItem?.productId === args.productId && (active || grace),
		status:
			state === 'SUBSCRIPTION_STATE_PENDING'
				? 'pending'
				: active
					? 'active'
					: grace
						? 'grace_period'
						: hold
						? 'past_due'
						: 'expired',
		productId: lineItem?.productId,
		currentPeriodStart,
		currentPeriodEnd: expiresAt,
		autoRenewing: lineItem?.autoRenewingPlan?.autoRenewEnabled === true,
		rawPayload: payload
	};
}

export async function verifyStorePurchase(
	env: Env,
	args: {
		store: BillingStore;
		productId: string;
		purchaseToken?: string | null;
		originalTransactionId?: string | null;
		transactionId?: string | null;
	}
) {
	if (args.store === 'app_store') return verifyApplePurchase(env, args);
	return verifyGooglePurchase(env, args);
}
