import { building, dev } from '$app/env';
import { isRedirect, redirect } from '@sveltejs/kit';
import type { Handle } from '@sveltejs/kit/hooks';
import { env, waitUntil } from 'cloudflare:workers';
import { hashSessionToken } from '#lib/server/auth.ts';
import { workspaceIntentFailure } from '#lib/server/workspaceIntent.ts';
import { sharedContentTermsFailure } from '#lib/server/sharedContentTerms.ts';
import { canRoleAccessFeature, isAppFeatureReleased, resolveFeatureKeyForUrl } from '#lib/features/appFeatures.ts';
import { loadAppFeatureModes } from '#lib/server/appFeatures.ts';
import { ensureTenantSchema } from '#lib/server/tenant.ts';
import {
	bootstrapBusinessForUser,
	getUserBusinessContext,
	isBusinessOnboardingComplete
} from '#lib/server/business.ts';
import {
	ACTIVE_BUSINESS_COOKIE,
	getActiveBusinessCookieDeleteOptions,
	getActiveBusinessCookieOptions
} from '#lib/server/activeBusiness.ts';
import { getBusinessTrialAccess } from '#lib/server/trial.ts';
import {
	getSessionCookieDeleteOptions,
	getSessionCookieName,
	getSessionCookieOptions,
	isNativeAppRequest
} from '#lib/server/authCookies.ts';
import { effectiveAppRoleFromBusinessRole } from '#lib/server/permissions.ts';
import { hasBusinessCapability } from '#lib/server/permissions.ts';
import { resolveBusinessCapabilityForPath } from '#lib/auth/routeCapabilities.ts';
import { wrapProductionSchemaGuard } from '#lib/server/schemaGuard.ts';
import { logOperationalError, logOperationalEvent } from '#lib/server/observability.ts';
import { processOperationalEvents } from '#lib/server/operationalEvents.ts';
import { findPlatformStaff, isPlatformStaffPath, isStaffSecurityPath, loadStaffStepUp, STAFF_SESSION_SECONDS } from '#lib/server/platformStaff.ts';
import { recordRequestDiagnostic } from '#lib/server/platformDiagnostics.ts';
import { LOGIN_CHALLENGE_PATH } from '#lib/security/loginChallenge.ts';

const OPERATIONAL_EVENT_MUTATION_PREFIXES = [
	'/register',
	'/admin',
	'/billing',
	'/lists',
	'/my-schedule',
	'/schedule',
	'/settings',
	'/tools/waste'
];

const guardCookies = new WeakMap<object, Map<string, string>>();

function rememberGuardCookie(event: Parameters<Handle>[0]['event'], name: string, value: string,
  options: Parameters<typeof event.cookies.serialize>[2]) {
  guardCookies.get(event)?.set(name, event.cookies.serialize(name, value, options));
}

function shouldDispatchOperationalEvents(pathname: string, method: string) {
	if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase())) return false;
	return OPERATIONAL_EVENT_MUTATION_PREFIXES.some(
		(prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
	);
}

function setSessionCookies(event: Parameters<Handle>[0]['event'], sessionToken: string) {
	const cookieName = getSessionCookieName();
	event.cookies.set(cookieName, sessionToken, getSessionCookieOptions(event.request));
	rememberGuardCookie(event, cookieName, sessionToken, getSessionCookieOptions(event.request));
	event.cookies.delete('session_id', { path: '/' });
	event.cookies.delete('session_id_pwa', { path: '/' });
	for (const name of ['session_id', 'session_id_pwa']) rememberGuardCookie(event, name, '', { path: '/', maxAge: 0 });
}

function clearSessionCookies(event: Parameters<Handle>[0]['event']) {
	const cookieName = getSessionCookieName();
	const deleteOptions = getSessionCookieDeleteOptions(event.request);
	event.cookies.delete(cookieName, deleteOptions);
	event.cookies.delete('session_id', { path: '/' });
	event.cookies.delete('session_id_pwa', { path: '/' });
	event.cookies.delete(ACTIVE_BUSINESS_COOKIE, getActiveBusinessCookieDeleteOptions(event.request));
	rememberGuardCookie(event, cookieName, '', { ...deleteOptions, maxAge: 0 });
	for (const name of ['session_id', 'session_id_pwa']) rememberGuardCookie(event, name, '', { path: '/', maxAge: 0 });
	rememberGuardCookie(event, ACTIVE_BUSINESS_COOKIE, '', { ...getActiveBusinessCookieDeleteOptions(event.request), maxAge: 0 });
}

function isTrustedStateChangingRequest(request: Request, requestUrl: URL) {
	const method = request.method.toUpperCase();
	if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
	const nativeRequest = isNativeAppRequest(request);
	const isNativeOrigin = (value: string) =>
		value === 'capacitor://localhost' || value === 'https://localhost';

	const origin = request.headers.get('origin');
	if (origin) {
		return origin === requestUrl.origin || (nativeRequest && isNativeOrigin(origin));
	}

	const referer = request.headers.get('referer');
	if (referer) {
		try {
			const refererOrigin = new URL(referer).origin;
			return (
				refererOrigin === requestUrl.origin ||
				(nativeRequest && isNativeOrigin(refererOrigin))
			);
		} catch {
			return false;
		}
	}

	const fetchSite = request.headers.get('sec-fetch-site');
	if (fetchSite) return fetchSite === 'same-origin' || fetchSite === 'same-site' || fetchSite === 'none';

	// Native HTTP may omit browser CSRF headers. Unknown non-native requests fail closed.
	return nativeRequest;
}

function applySecurityHeaders(response: Response, nativeLoginChallenge = false) {
	response.headers.set('x-content-type-options', 'nosniff');
	if (nativeLoginChallenge) response.headers.delete('x-frame-options');
	else response.headers.set('x-frame-options', 'DENY');
	if (!response.headers.has('content-security-policy')) response.headers.set(
		'content-security-policy',
		[
			"default-src 'self'",
			"base-uri 'self'",
			"object-src 'none'",
			"frame-ancestors 'none'",
			"img-src 'self' data: blob: https:",
			"font-src 'self' data: https://fonts.gstatic.com",
			"style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
			"script-src 'self' https://challenges.cloudflare.com",
			"connect-src 'self' https://challenges.cloudflare.com",
			"frame-src https://challenges.cloudflare.com",
			"media-src 'self' blob:",
			"form-action 'self'",
			...(dev ? [] : ['upgrade-insecure-requests'])
		].join('; ')
	);
	if (nativeLoginChallenge || response.headers.get('referrer-policy') !== 'no-referrer') {
		response.headers.set('referrer-policy', nativeLoginChallenge ? 'no-referrer' : 'strict-origin-when-cross-origin');
	}
	response.headers.set(
		'permissions-policy',
		'camera=(), geolocation=(), microphone=(), payment=(self)'
	);
	response.headers.set('cross-origin-opener-policy', 'same-origin');
	response.headers.set('origin-agent-cluster', '?1');
	response.headers.set('x-permitted-cross-domain-policies', 'none');
	response.headers.set('x-download-options', 'noopen');

	if (!dev) {
		response.headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains; preload');
	}

	return response;
}

const handleRequest: Handle = async ({ event, resolve }) => {
	const { pathname } = event.url;
	const loginPath = isPlatformStaffPath(pathname) ? '/login?staff=1' : '/login';
	const expiredLoginPath = `${loginPath}${loginPath.includes('?') ? '&' : '?'}error=session`;
	if (building && pathname === '/[fallback]') {
		return applySecurityHeaders(await resolve(event));
	}
	event.locals.env = env as App.RuntimeEnv;
	if (pathname === LOGIN_CHALLENGE_PATH) {
		if (!['GET', 'HEAD'].includes(event.request.method)) {
			return applySecurityHeaders(new Response('Method not allowed.', {
				status: 405, headers: { allow: 'GET, HEAD', 'cache-control': 'no-store' }
			}));
		}
		return applySecurityHeaders(await resolve(event), true);
	}
	const rawDb = event.locals.env.DB;
	event.locals.DB = rawDb
		? wrapProductionSchemaGuard(
				rawDb,
				dev || event.locals.env.ALLOW_RUNTIME_SCHEMA_MUTATION === 'true'
			)
		: rawDb;
	event.locals.MEDIA_BUCKET = event.locals.env.DOC_MEDIA;
	const isAuthRoute =
		pathname.startsWith('/login') ||
		pathname.startsWith('/register') ||
		pathname.startsWith('/forgot-password') ||
		pathname.startsWith('/reset-password') ||
		pathname.startsWith('/logout');
	const isPublicMarketingRoute =
		pathname === '/' ||
		pathname === '/about' ||
		pathname === '/features' ||
		pathname === '/how-it-works' ||
		pathname === '/pricing' ||
		pathname === '/support' ||
		pathname === '/privacy' ||
		pathname === '/terms' ||
		pathname === '/billing-terms' ||
		pathname === '/account-deletion' ||
    pathname === '/ownership-transfer';

	const isPublicApiRoute =
		pathname.startsWith('/api/internal/schema-readiness') ||
		pathname === '/api/internal/operational-events/process' ||
		pathname === '/api/internal/temperature-monitoring/process' ||
		(pathname === '/api/temps' && event.request.method === 'POST') ||
		pathname.startsWith('/api/billing/app-store-notifications') ||
		pathname.startsWith('/api/billing/google-play-notifications');
	const isBillingRoute = pathname === '/billing' || pathname.startsWith('/billing/');
	const isAccountLifecycleRoute = pathname === '/account-deletion' || pathname === '/ownership-transfer';
	const isBillingRecoveryApiRoute =
		pathname === '/api/billing/products' ||
		pathname === '/api/billing/status' ||
		pathname === '/api/billing/native-purchase';
	const isBillingRecoveryRoute = isBillingRoute || isBillingRecoveryApiRoute;
	const isWorkspaceSwitchRoute = pathname === '/workspace/switch';
	const isWorkspaceSelectionRoute = pathname === '/workspace' || isWorkspaceSwitchRoute;
	const isAccessRecoveryRoute = isBillingRecoveryRoute || isWorkspaceSelectionRoute || isAccountLifecycleRoute;

	const isPrivateRoute = !isAuthRoute && !isPublicMarketingRoute && !isPublicApiRoute;
	if (!isPublicApiRoute && !isTrustedStateChangingRequest(event.request, event.url)) {
		logOperationalEvent({
			level: 'warn',
			event: 'cross_site_state_change_rejected',
			request: event.request,
			route: pathname,
			status: 403
		});
		return applySecurityHeaders(new Response('Forbidden', { status: 403 }));
	}
	const resolveWithNoStore = async () => {
		const response = await resolve(event);
		if (
			response.status < 500 &&
			(!pathname.startsWith('/register') || response.status < 400) &&
			event.locals.DB &&
			event.locals.env &&
			shouldDispatchOperationalEvents(pathname, event.request.method)
		) {
			const delivery = processOperationalEvents(event.locals.DB, {
				env: event.locals.env,
				request: event.request,
				limit: 25
			}).catch((error) => {
				logOperationalError({
					event: 'operational_event_background_delivery_failed',
					request: event.request,
					businessId: event.locals.businessId,
					userId: event.locals.userId,
					route: pathname,
					error
				});
			});
			waitUntil(delivery);
		}
		response.headers.set('cache-control', 'no-store, no-cache, must-revalidate, max-age=0');
		response.headers.set('pragma', 'no-cache');
		response.headers.set('expires', '0');
		if (event.url.searchParams.has('lifecycle')) response.headers.set('referrer-policy', 'no-referrer');
		return applySecurityHeaders(response);
	};
	const resolvePublicOrAuthRoute = async () =>
		isAuthRoute ? resolveWithNoStore() : applySecurityHeaders(await resolve(event));

	const db = event.locals.DB;
	const primaryCookie = getSessionCookieName();
	const sessionToken =
		event.cookies.get(primaryCookie) ??
		event.cookies.get('session_id') ??
		event.cookies.get('session_id_pwa');

	if (!db) {
		if (isPrivateRoute) {
			logOperationalEvent({
				level: 'error',
				event: 'db_unavailable_private_route',
				request: event.request,
				route: pathname,
				status: 503
			});
			return applySecurityHeaders(new Response('Application temporarily unavailable.', {
				status: 503, headers: { 'cache-control': 'no-store' }
			}));
		}
		return resolvePublicOrAuthRoute();
	}

	if (!sessionToken) {
		if (isPrivateRoute) {
			clearSessionCookies(event);
			throw redirect(303, loginPath);
		}
		return resolvePublicOrAuthRoute();
	}
	try {
		const now = Math.floor(Date.now() / 1000);
		const sessionTokenHash = await hashSessionToken(sessionToken);
		const session = await db
			.prepare(
				`
			SELECT
				s.id,
				s.user_id,
				s.device_id,
				s.expires_at,
				s.revoked_at,
				s.session_token_hash,
				s.last_seen_at,
				d.id AS found_device_id,
				d.user_id AS device_user_id,
				d.revoked_at AS device_revoked_at,
				u.id AS found_user_id,
				u.role AS user_role,
				COALESCE(u.is_active, 1) AS user_is_active
			FROM sessions s
			LEFT JOIN devices d ON d.id = s.device_id
			LEFT JOIN users u ON u.id = s.user_id
			WHERE s.session_token_hash = ?
			   OR (s.session_token_hash = ? AND length(s.session_token_hash) <> 64)
			LIMIT 1
		`
			)
			.bind(sessionTokenHash, sessionToken)
			.first<{
				id: string;
				user_id: string;
				device_id: string | null;
				expires_at: number;
				revoked_at: number | null;
				session_token_hash: string;
				last_seen_at: number;
				found_device_id: string | null;
				device_user_id: string | null;
				device_revoked_at: number | null;
				found_user_id: string | null;
				user_role: string | null;
				user_is_active: number;
			}>();

		if (!session || session.revoked_at !== null || session.expires_at <= now) {
			logOperationalEvent({
				level: 'warn',
				event: 'session_rejected',
				request: event.request,
				route: pathname,
				status: 401,
				metadata: { reason: !session ? 'missing' : session.revoked_at !== null ? 'revoked' : 'expired' }
			});
			clearSessionCookies(event);
			if (isPrivateRoute) throw redirect(303, expiredLoginPath);
			return resolvePublicOrAuthRoute();
		}

		if (session.device_id && (!session.found_device_id || session.device_revoked_at !== null || session.device_user_id !== session.user_id)) {
			logOperationalEvent({
				level: 'warn',
				event: 'session_device_rejected',
				request: event.request,
				userId: session.found_user_id,
				sessionId: session.id,
				route: pathname,
				status: 401,
				metadata: { reason: !session.found_device_id ? 'missing_device' : 'revoked_device' }
			});
			clearSessionCookies(event);
			if (isPrivateRoute) throw redirect(303, expiredLoginPath);
			return resolvePublicOrAuthRoute();
		}
		if (!session.found_user_id) {
			logOperationalEvent({
				level: 'warn',
				event: 'session_user_missing',
				request: event.request,
				sessionId: session.id,
				route: pathname,
				status: 401
			});
			clearSessionCookies(event);
			if (isPrivateRoute) throw redirect(303, expiredLoginPath);
			return resolvePublicOrAuthRoute();
		}
		if (session.user_is_active !== 1) {
			logOperationalEvent({
				level: 'warn',
				event: 'session_user_inactive',
				request: event.request,
				userId: session.found_user_id,
				sessionId: session.id,
				route: pathname,
				status: 401
			});
			clearSessionCookies(event);
			if (isPrivateRoute) throw redirect(303, expiredLoginPath);
			return resolvePublicOrAuthRoute();
		}

		// Upgrade legacy plaintext token storage to hashed token.
		if (session.session_token_hash === sessionToken) {
			const replacementToken = crypto.randomUUID();
			const replacementHash = await hashSessionToken(replacementToken);
			const upgraded = await db
				.prepare(
					`
				UPDATE sessions
				SET session_token_hash = ?, last_seen_at = ?
				WHERE id = ? AND session_token_hash = ? AND revoked_at IS NULL AND expires_at > ?
			`
				)
				.bind(replacementHash, now, session.id, sessionToken, now)
				.run();
			if (upgraded.meta.changes !== 1) {
				clearSessionCookies(event);
				if (isPrivateRoute) throw redirect(303, expiredLoginPath);
				return resolvePublicOrAuthRoute();
			}
			setSessionCookies(event, replacementToken);
		} else {
			// Throttle session touch writes so high page traffic does not write on every request.
			if (now - (session.last_seen_at ?? 0) >= 300) {
				await db
					.prepare(
						`
					UPDATE sessions
					SET last_seen_at = ?
					WHERE id = ?
				`
					)
					.bind(now, session.id)
					.run();
			}

			// Normalize to a single canonical cookie key only when legacy key was used.
			if (!event.cookies.get(primaryCookie)) {
				setSessionCookies(event, sessionToken);
			}
		}

		// Platform staff never inherit authority from a restaurant role or billing state.
		if (isPlatformStaffPath(pathname) ||
			((pathname === '/login' || pathname === '/logout') && event.url.searchParams.get('staff') === '1')) {
			let staff;
			try {
				staff = await findPlatformStaff(db, session.found_user_id);
			} catch (error) {
				logOperationalError({ event: 'platform_staff_lookup_failed', request: event.request, route: pathname, error });
				return applySecurityHeaders(new Response('Staff console unavailable.', {
					status: 503, headers: { 'cache-control': 'no-store' }
				}));
			}
			if (isPlatformStaffPath(pathname) && !staff) {
				return applySecurityHeaders(new Response('Staff access required.', {
					status: 403, headers: { 'cache-control': 'no-store' }
				}));
			}
			if (staff) {
				event.locals.userId = session.found_user_id;
				event.locals.sessionId = session.id;
				event.locals.platformStaff = staff;
				let staffVerified = false;
				try {
					staffVerified = !isPlatformStaffPath(pathname) || isStaffSecurityPath(pathname) ||
						Boolean(await loadStaffStepUp(db, staff.userId, session.id, now, STAFF_SESSION_SECONDS));
				} catch (error) {
					logOperationalError({ event: 'platform_staff_verification_failed', request: event.request, route: pathname, error });
					return applySecurityHeaders(new Response('Staff console unavailable.', {
						status: 503, headers: { 'cache-control': 'no-store' }
					}));
				}
				if (!staffVerified) {
					throw redirect(303, `/staff/security?next=${encodeURIComponent(pathname + event.url.search)}`);
				}
				if (pathname === '/staff/equipment' && !isAppFeatureReleased('temps')) {
					throw redirect(303, '/staff');
				}
				return resolveWithNoStore();
			}
		}

		const requestedBusinessId = event.cookies.get(ACTIVE_BUSINESS_COOKIE) ?? null;
		const existingBusinessContext = await getUserBusinessContext(
			db,
			session.found_user_id,
			requestedBusinessId
		);
		if (!existingBusinessContext && !dev) {
			if (isAuthRoute || isWorkspaceSelectionRoute || isAccountLifecycleRoute) {
				event.locals.userId = session.found_user_id;
				event.locals.sessionId = session.id;
				event.locals.userRole = 'user';
				return resolveWithNoStore();
			}
			logOperationalEvent({
				level: 'error',
				event: 'session_business_missing',
				request: event.request,
				userId: session.found_user_id,
				sessionId: session.id,
				route: pathname,
				status: 401
			});
			clearSessionCookies(event);
			if (isPrivateRoute) throw redirect(303, '/login?error=workspace');
			return resolvePublicOrAuthRoute();
		}
		const businessContext =
			existingBusinessContext ??
			(await bootstrapBusinessForUser(db, session.found_user_id, session.user_role, null));
		await ensureTenantSchema(db);

		if (!isAuthRoute && !isPublicApiRoute && !isWorkspaceSelectionRoute && (isPrivateRoute || pathname === '/support')) {
			const conflict = await workspaceIntentFailure(db, event.request, event.url,
				session.found_user_id, businessContext.businessId, requestedBusinessId);
			if (conflict) return applySecurityHeaders(conflict);
		}

		if (requestedBusinessId !== businessContext.businessId) {
			event.cookies.set(
				ACTIVE_BUSINESS_COOKIE,
				businessContext.businessId,
				getActiveBusinessCookieOptions(event.request)
			);
			rememberGuardCookie(event, ACTIVE_BUSINESS_COOKIE, businessContext.businessId, getActiveBusinessCookieOptions(event.request));
		}

		event.locals.userId = session.found_user_id;
		event.locals.sessionId = session.id;
		event.locals.userRole = effectiveAppRoleFromBusinessRole(
			businessContext.businessRole,
			businessContext.businessPermissionTemplate,
			businessContext.businessCapabilities
		);
		event.locals.businessId = businessContext.businessId;
		event.locals.businessName = businessContext.businessName;
		event.locals.businessLogoUrl = businessContext.businessLogoUrl;
		event.locals.businessTimeZone = businessContext.businessTimeZone;
		event.locals.businessSlug = businessContext.businessSlug;
		event.locals.businessPlan = businessContext.businessPlan;
		event.locals.businessRole = businessContext.businessRole;
		event.locals.businessPermissionTemplate = businessContext.businessPermissionTemplate;
		event.locals.businessPositionId = businessContext.businessPositionId;
		event.locals.businessPositionName = businessContext.businessPositionName;
		event.locals.businessCapabilityOverrides = businessContext.businessCapabilityOverrides;
		event.locals.businessCapabilities = businessContext.businessCapabilities;
		event.locals.businessOnboardingComplete = await isBusinessOnboardingComplete(
			db,
			businessContext.businessId
		);
		event.locals.featureModes = await loadAppFeatureModes(db, businessContext.businessId);

		const trialAccess = isPrivateRoute
			? await getBusinessTrialAccess(db, businessContext.businessId, now)
			: null;
		if (trialAccess && !trialAccess.allowApp) {
			if (!isAccessRecoveryRoute) {
				logOperationalEvent({
					level: 'warn',
					event: 'billing_access_required',
					request: event.request,
					businessId: businessContext.businessId,
					userId: session.found_user_id,
					sessionId: session.id,
					route: pathname,
					status: 402,
					metadata: { status: trialAccess.mode }
				});
				if (pathname.startsWith('/api/')) {
					return applySecurityHeaders(
						new Response(
							JSON.stringify({ ok: false, error: 'Active workspace subscription required.' }),
							{
								status: 402,
								headers: {
									'content-type': 'application/json; charset=utf-8',
									'cache-control': 'no-store'
								}
							}
						)
					);
				}
				throw redirect(303, '/billing?access=required');
			}
		}

		const requiredCapability = resolveBusinessCapabilityForPath(pathname);
		const allowInactiveBillingSummary =
			isBillingRoute && Boolean(trialAccess && !trialAccess.allowApp);
		if (
			isPrivateRoute &&
			requiredCapability &&
			!allowInactiveBillingSummary &&
			!hasBusinessCapability(
				event.locals.businessRole,
				event.locals.businessPermissionTemplate,
				requiredCapability,
				event.locals.businessCapabilities
			)
		) {
			event.locals.platformDiagnosticStatus = 403;
			logOperationalEvent({
				level: 'warn',
				event: 'tenant_access_denied',
				request: event.request,
				businessId: businessContext.businessId,
				userId: session.found_user_id,
				sessionId: session.id,
				route: pathname,
				status: 403,
				metadata: { capability: requiredCapability, reason: 'permission' }
			});
			throw redirect(303, '/app');
		}

		const gatedFeature = resolveFeatureKeyForUrl(event.url);
		if (isPrivateRoute && gatedFeature) {
			const featureMode = event.locals.featureModes[gatedFeature];
			if (
				!canRoleAccessFeature(
					featureMode,
					event.locals.businessRole ?? event.locals.userRole,
					gatedFeature,
					event.locals.businessPermissionTemplate,
					event.locals.businessCapabilities
				)
			) {
				event.locals.platformDiagnosticStatus = 403;
				logOperationalEvent({
					level: 'warn',
					event: 'tenant_access_denied',
					request: event.request,
					businessId: businessContext.businessId,
					userId: session.found_user_id,
					sessionId: session.id,
					route: pathname,
					status: 403,
					metadata: { feature: gatedFeature, reason: 'feature_mode' }
				});
				throw redirect(303, event.locals.userRole === 'admin' ? '/admin' : '/app');
			}
		}

		try {
			const termsFailure = await sharedContentTermsFailure(db, event.request, event.url, session.found_user_id);
			if (termsFailure) return applySecurityHeaders(termsFailure);
		} catch (error) {
			logOperationalError({ event: 'shared_content_terms_unavailable', request: event.request, route: pathname, error });
			return applySecurityHeaders(new Response('Terms are temporarily unavailable. Please try again.', {
				status: 503, headers: { 'cache-control': 'no-store' }
			}));
		}
		return resolveWithNoStore();
	} catch (error) {
		if (isRedirect(error)) {
			throw error;
		}
		event.locals.platformDiagnosticStatus = 503;
		logOperationalError({
			event: 'request_guard_error',
			request: event.request,
			route: pathname,
			status: 503,
			error
		});
		return applySecurityHeaders(new Response('Application temporarily unavailable.', {
			status: 503, headers: { 'cache-control': 'no-store' }
		}));
	}
};

export const handle: Handle = async ({ event, resolve }) => {
	const started = performance.now();
	guardCookies.set(event, new Map());
	const capture = (status: number) => {
		if (building) return;
		const recording = recordRequestDiagnostic(event, event.locals.platformDiagnosticStatus ?? status, performance.now() - started)
			.catch(() => console.warn('Platform diagnostic recording unavailable.'));
		// Telemetry must never change the response, session, or result of a business operation.
		try { waitUntil(recording); } catch { void recording; }
	};
	try {
		const response = await handleRequest({ event, resolve });
		capture(response.status);
		return response;
	} catch (error) {
		const status = error && typeof error === 'object' && 'status' in error ? Number(error.status) : 500;
		capture(Number.isInteger(status) && status >= 300 && status <= 599 ? status : 500);
		if (isRedirect(error)) {
			const actionRequest = event.request.method === 'POST' && event.request.headers.get('x-sveltekit-action') === 'true';
			const response = event.isDataRequest || actionRequest
				? Response.json({ type: 'redirect', status: error.status, location: error.location })
				: new Response(null, { status: error.status, headers: { location: error.location } });
			response.headers.set('cache-control', 'no-store, no-cache, must-revalidate, max-age=0');
			response.headers.set('pragma', 'no-cache');
			response.headers.set('expires', '0');
			for (const cookie of guardCookies.get(event)?.values() ?? []) response.headers.append('set-cookie', cookie);
			return applySecurityHeaders(response);
		}
		throw error;
	} finally {
		guardCookies.delete(event);
	}
};
