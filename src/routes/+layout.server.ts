import type { LayoutServerLoad } from './$types';
import {
	buildFeatureAccess,
	defaultAppFeatureModes,
	type AppFeatureModes
} from '#lib/features/appFeatures.ts';
import { loadUserBusinessMemberships } from '#lib/server/business.ts';
import { hasAcceptedCurrentTerms, LIABILITY_AGREEMENT_VERSION } from '#lib/server/legal.ts';

export const load: LayoutServerLoad = async ({ locals }) => {
	const featureModes: AppFeatureModes = locals.featureModes ?? defaultAppFeatureModes;
	if (locals.platformStaff) {
		return { user: null, featureModes, featureAccess: buildFeatureAccess(featureModes, null) };
	}
	if (!locals.userId) {
		return {
			user: null,
			featureModes,
			featureAccess: buildFeatureAccess(featureModes, null)
		};
	}

	const businesses =
		locals.DB && locals.userId ? await loadUserBusinessMemberships(locals.DB, locals.userId) : [];
	const onboardingPacket = locals.DB && locals.businessId
		? await locals.DB
				.prepare(
					`
					SELECT id
					FROM employee_onboarding_packages
					WHERE business_id = ? AND user_id = ?
					ORDER BY updated_at DESC
					LIMIT 1
					`
				)
				.bind(locals.businessId, locals.userId)
				.first<{ id: string }>()
				.catch(() => null)
		: null;
	const preferences = locals.DB && locals.userId
		? await locals.DB
				.prepare(
					`
					SELECT dark_mode, push_updates
					FROM user_preferences
					WHERE user_id = ?
					LIMIT 1
					`
				)
				.bind(locals.userId)
				.first<{ dark_mode: number; push_updates: number }>()
				.catch(() => null)
		: null;

	const sharedContentTermsAccepted = locals.DB && locals.businessId
		? await hasAcceptedCurrentTerms(locals.DB, locals.userId).catch(() => false)
		: false;

	return {
		user: {
			id: locals.userId,
			sharedContentTermsAccepted,
			sharedContentTermsVersion: LIABILITY_AGREEMENT_VERSION,
			role: locals.userRole,
			businessId: locals.businessId ?? null,
			businessName: locals.businessName ?? null,
			businessLogoUrl: locals.businessLogoUrl ?? null,
			businessTimeZone: locals.businessTimeZone ?? 'UTC',
			businessRole: locals.businessRole ?? null,
			businessPermissionTemplate: locals.businessPermissionTemplate ?? null,
			businessPositionId: locals.businessPositionId ?? null,
			businessPositionName: locals.businessPositionName ?? null,
			businessCapabilities: locals.businessCapabilities ?? [],
			businessOnboardingComplete: locals.businessOnboardingComplete ?? false,
			hasEmployeeOnboarding: Boolean(onboardingPacket?.id),
			businesses,
			preferredTheme: preferences?.dark_mode === 1 ? 'dark' : 'light',
			pushNotificationsEnabled: preferences?.push_updates === 1
		},
		featureModes,
		featureAccess: buildFeatureAccess(
			featureModes,
			locals.businessRole ?? locals.userRole,
			locals.businessPermissionTemplate,
			locals.businessCapabilities
		)
	};
};
