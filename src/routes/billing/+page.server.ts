import { fail, isRedirect, redirect, type Actions } from '@sveltejs/kit';
import { dev } from '$app/env';
import { isAppFeatureReleased } from '#lib/features/appFeatures.ts';
import {
	cancelBusinessAccess,
	convertBusinessToPaid,
	ensureTrialSchema,
	getBusinessTrialAccess,
	getRequestIpAddress
} from '#lib/server/trial.ts';
import {
	readBusinessEntitlements,
	readStoreProducts,
	readStoreBillingPlaceholder,
	upsertStoreBillingPlaceholder
} from '#lib/server/storeBilling.ts';
import { isStoreVerificationConfigured } from '#lib/server/storeVerification.ts';
import {
	getSessionCookieDeleteOptions,
	getSessionCookieName
} from '#lib/server/authCookies.ts';
import { logOperationalError, logOperationalEvent } from '#lib/server/observability.ts';
import { hasBusinessCapability, type BusinessCapability } from '#lib/server/permissions.ts';
import { recordOperationalEventBestEffort } from '#lib/server/operationalEvents.ts';
import type { PageServerLoad } from './$types';

const PLAN_TIER_MAP: Record<string, 'starter' | 'growth' | 'enterprise'> = {
	small: 'starter',
	medium: 'growth',
	large: 'enterprise',
	starter: 'starter',
	growth: 'growth',
	enterprise: 'enterprise'
};

function clearSessionCookies(
	cookies: Parameters<Actions['convert']>[0]['cookies'],
	request: Request
) {
	const cookieName = getSessionCookieName();
	const deleteOptions = getSessionCookieDeleteOptions(request);
	cookies.delete(cookieName, deleteOptions);
	cookies.delete('session_id', { path: '/' });
	cookies.delete('session_id_pwa', { path: '/' });
}

function canManageBilling(
	role: string | undefined,
	permissionTemplate: string | undefined,
	capabilities?: readonly BusinessCapability[]
) {
	return hasBusinessCapability(role, permissionTemplate, 'manage_billing', capabilities);
}

export const load: PageServerLoad = async ({ locals, url }) => {
	if (!locals.userId || !locals.DB || !locals.businessId) {
		throw redirect(303, '/login');
	}

	await ensureTrialSchema(locals.DB);
	const trial = await getBusinessTrialAccess(locals.DB, locals.businessId);
	const business = await locals.DB
		.prepare(
			`
      SELECT
        name,
        plan_tier,
        addon_temp_monitoring
      FROM businesses
      WHERE id = ?
      LIMIT 1
    `
		)
		.bind(locals.businessId)
		.first<{
			name: string;
			plan_tier: string;
			addon_temp_monitoring: number;
		}>();

	if (!business) {
		throw redirect(303, '/login?error=session');
	}
	const storeBillingPlaceholder = await readStoreBillingPlaceholder(locals.DB, locals.businessId);
	const env = locals.env ?? ({ DB: locals.DB } as App.RuntimeEnv);
	const storeProducts = (await readStoreProducts(locals.DB)).filter((product) =>
		isStoreVerificationConfigured(env, product.store)
	);
	const storeEntitlements = await readBusinessEntitlements(locals.DB, locals.businessId);
	let registeredSensorCount = 0;
	if (isAppFeatureReleased('temps')) try {
		const sensorCount = await locals.DB
			.prepare(
				`SELECT COUNT(*) AS count
				 FROM temperature_sensor_nodes
				 WHERE business_id = ? AND is_active = 1`
			)
			.bind(locals.businessId)
			.first<{ count: number }>();
		registeredSensorCount = Number(sensorCount?.count ?? 0);
	} catch {
		registeredSensorCount = 0;
	}
	const activeEntitlements = storeEntitlements.filter((entitlement) => entitlement.status === 'active');
	const activePlanEntitlement = activeEntitlements.find((entitlement) => entitlement.plan_tier);
	const appStoreProductId =
		activeEntitlements.find((entitlement) => entitlement.store === 'app_store')?.product_id ??
		storeProducts.find(
			(product) => product.store === 'app_store' && product.plan_tier === activePlanEntitlement?.plan_tier
		)?.product_id ??
		null;
	const googleProductId =
		activeEntitlements.find((entitlement) => entitlement.store === 'google_play')?.product_id ??
		storeProducts.find(
			(product) =>
				product.store === 'google_play' && product.plan_tier === activePlanEntitlement?.plan_tier
		)?.product_id ??
		null;
	const googleManageParams = new URLSearchParams();
	if (locals.businessId && locals.env.GOOGLE_PLAY_PACKAGE_NAME) {
		googleManageParams.set('package', locals.env.GOOGLE_PLAY_PACKAGE_NAME);
	}
	if (googleProductId) googleManageParams.set('sku', googleProductId);
	const googleManageQuery = googleManageParams.toString();

	return {
		business: {
			name: business.name,
			planTier: business.plan_tier,
			addOnTempMonitoring: business.addon_temp_monitoring === 1
		},
		trial,
		registeredSensorCount,
		canManageBilling: canManageBilling(
			locals.businessRole,
			locals.businessPermissionTemplate,
			locals.businessCapabilities
		),
		localMode: dev,
		storeProducts: storeProducts.map((product) => ({
			store: product.store,
			productId: product.product_id,
			displayName: product.display_name,
			entitlementKey: product.entitlement_key,
			planTier: product.plan_tier,
			priceCents: product.price_cents,
			currency: product.currency,
			addOnTempMonitoring: product.addon_temp_monitoring === 1
		})),
		storeEntitlements: storeEntitlements.map((entitlement) => ({
			store: entitlement.store,
			productId: entitlement.product_id,
			entitlementKey: entitlement.entitlement_key,
			planTier: entitlement.plan_tier,
			status: entitlement.status,
			currentPeriodEnd: entitlement.current_period_end,
			autoRenewing: entitlement.auto_renewing === 1
		})),
		manageLinks: {
			appStore: 'https://apps.apple.com/account/subscriptions',
			googlePlay: `https://play.google.com/store/account/subscriptions${googleManageQuery ? `?${googleManageQuery}` : ''}`
		},
		storeBillingPlaceholder: storeBillingPlaceholder
			? {
					preferredStore: storeBillingPlaceholder.preferred_store,
					status: storeBillingPlaceholder.status,
					planTier: storeBillingPlaceholder.plan_tier,
					addOnTempMonitoring: storeBillingPlaceholder.addon_temp_monitoring === 1
				}
			: null,
		storeStatus: String(url.searchParams.get('store') ?? '').trim().toLowerCase() || null
	};
};

export const actions: Actions = {
	convert: async ({ request, locals }) => {
		try {
			if (!locals.userId || !locals.DB || !locals.businessId) {
				throw redirect(303, '/login');
			}
			if (!canManageBilling(locals.businessRole, locals.businessPermissionTemplate, locals.businessCapabilities)) {
				logOperationalEvent({
					level: 'warn',
					event: 'billing_access_denied',
					request,
					businessId: locals.businessId,
					userId: locals.userId,
					status: 403,
					metadata: { action: 'convert', reason: 'role' }
				});
				return fail(403, { error: 'Only owner or manager can manage billing.' });
			}

			const form = await request.formData();
			const planRaw = String(form.get('plan_tier') ?? 'small').trim().toLowerCase();
			const storeBillingPreference = String(form.get('store_billing_preference') ?? 'both')
				.trim()
				.toLowerCase();
			const planTier = PLAN_TIER_MAP[planRaw] ?? 'starter';
			let addOnTempMonitoring = String(form.get('addon_temp_monitoring') ?? '') === '1';
			if (!isAppFeatureReleased('temps')) {
				const previous = (!dev && await readStoreBillingPlaceholder(locals.DB, locals.businessId)) ||
					await locals.DB.prepare('SELECT addon_temp_monitoring FROM businesses WHERE id = ?')
						.bind(locals.businessId).first<{ addon_temp_monitoring: number }>();
				if (!previous) return fail(404, { error: 'Business not found.' });
				addOnTempMonitoring = previous.addon_temp_monitoring === 1;
			}

			if (!dev) {
				logOperationalEvent({
					level: 'info',
					event: 'billing_conversion_queued',
					request,
					businessId: locals.businessId,
					userId: locals.userId,
					status: 202,
					metadata: { action: 'convert', source: 'store_billing' }
				});
				await upsertStoreBillingPlaceholder(locals.DB, {
					businessId: locals.businessId,
					ownerUserId: locals.userId,
					preferredStore: storeBillingPreference,
					planTier,
					addOnTempMonitoring,
					status: 'queued'
				});
				await recordOperationalEventBestEffort(
					locals.DB,
					{
						businessId: locals.businessId,
						eventType: 'billing.conversion.queued',
						category: 'billing',
						actorUserId: locals.userId,
						subjectType: 'business',
						subjectId: locals.businessId,
						title: 'Billing conversion queued',
						payload: { planTier, addOnTempMonitoring, storeBillingPreference }
					},
					request
				);
				throw redirect(303, '/billing?store=queued');
			}

			const converted = await convertBusinessToPaid(locals.DB, {
				businessId: locals.businessId,
				ownerUserId: locals.userId,
				planTier,
				addOnTempMonitoring
			});
			if (!converted) return fail(409, { error: 'This restaurant cannot be reactivated.' });
			logOperationalEvent({
				level: 'info',
				event: 'billing_conversion_completed',
				request,
				businessId: locals.businessId,
				userId: locals.userId,
				status: 200,
				metadata: { action: 'convert', source: 'local_dev' }
			});
			await recordOperationalEventBestEffort(
				locals.DB,
				{
					businessId: locals.businessId,
					eventType: 'billing.conversion.completed',
					category: 'billing',
					actorUserId: locals.userId,
					subjectType: 'business',
					subjectId: locals.businessId,
					title: 'Billing conversion completed',
					payload: { planTier, addOnTempMonitoring }
				},
				request
			);
			throw redirect(303, '/app?billing=active&mode=local');
		} catch (error) {
			if (isRedirect(error)) throw error;
			const message = error instanceof Error ? error.message : String(error ?? '');
			logOperationalError({
				event: 'billing_conversion_failed',
				request,
				businessId: locals.businessId,
				userId: locals.userId,
				status: 500,
				error,
				message
			});
			return fail(500, { error: 'Could not activate paid workspace right now.' });
		}
	},
	cancel: async ({ request, locals, cookies }) => {
		try {
			if (!locals.userId || !locals.DB || !locals.businessId) {
				throw redirect(303, '/login');
			}
			if (!canManageBilling(locals.businessRole, locals.businessPermissionTemplate, locals.businessCapabilities)) {
				logOperationalEvent({
					level: 'warn',
					event: 'billing_access_denied',
					request,
					businessId: locals.businessId,
					userId: locals.userId,
					status: 403,
					metadata: { action: 'cancel', reason: 'role' }
				});
				return fail(403, { error: 'Only owner or manager can cancel this workspace.' });
			}

			if (!locals.sessionId || !await cancelBusinessAccess(locals.DB, {
				businessId: locals.businessId, requestedByUserId: locals.userId, sessionId: locals.sessionId, request
			})) return fail(409, { error: 'Your workspace access changed. Refresh and try again.' });
			await recordOperationalEventBestEffort(
				locals.DB,
				{
					businessId: locals.businessId,
					eventType: 'billing.workspace.canceled',
					category: 'billing',
					severity: 'warning',
					actorUserId: locals.userId,
					subjectType: 'business',
					subjectId: locals.businessId,
					title: 'Workspace canceled'
				},
				request
			);
			logOperationalEvent({
				level: 'warn',
				event: 'billing_workspace_canceled',
				request,
				businessId: locals.businessId,
				userId: locals.userId,
				status: 200,
				metadata: { action: 'cancel' }
			});

			clearSessionCookies(cookies, request);
			throw redirect(303, '/login?trial=canceled');
		} catch (error) {
			if (isRedirect(error)) throw error;
			const message = error instanceof Error ? error.message : String(error ?? '');
			logOperationalError({
				event: 'billing_cancel_failed',
				request,
				businessId: locals.businessId,
				userId: locals.userId,
				status: 500,
				error,
				message
			});
			return fail(500, { error: 'Could not cancel workspace setup right now.' });
		}
	}
};
