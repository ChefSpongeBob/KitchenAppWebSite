import { fail, type Actions } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import {
  appFeatureDefinitions,
  isAppFeatureReleased,
  isValidAppFeatureMode,
  type AppFeatureKey,
  type AppFeatureMode
} from '#lib/features/appFeatures.ts';
import { requireAdmin } from '#lib/server/admin.ts';
import { loadAppFeatureModes, saveAppFeatureModes } from '#lib/server/appFeatures.ts';

const releasedFeatures = appFeatureDefinitions.filter((feature) => isAppFeatureReleased(feature.key));

export const load: PageServerLoad = async ({ locals }) => {
  requireAdmin(locals.userRole);
  const db = locals.DB;

  if (!db) {
    return {
      features: releasedFeatures.map((feature) => ({
        ...feature,
        mode: 'all' as AppFeatureMode
      }))
    };
  }

  const featureModes = await loadAppFeatureModes(db, locals.businessId);
  return {
    features: releasedFeatures.map((feature) => ({
      ...feature,
      mode: featureModes[feature.key]
    }))
  };
};

export const actions: Actions = {
  save: async ({ request, locals }) => {
    requireAdmin(locals.userRole);
    const db = locals.DB;
    if (!db) {
      return fail(503, { error: 'Database is not configured.' });
    }
    if (!locals.businessId) {
      return fail(400, { error: 'No active business was found for this account.' });
    }

    const formData = await request.formData();
    const nextModes: Partial<Record<AppFeatureKey, AppFeatureMode>> = {};
    for (const feature of releasedFeatures) {
      const value = String(formData.get(`feature_${feature.key}`) ?? '').trim();
      if (!isValidAppFeatureMode(value)) {
        return fail(400, { error: `Invalid mode selected for ${feature.label}.` });
      }
      nextModes[feature.key] = value;
    }

    await saveAppFeatureModes(db, nextModes, locals.userId ?? null, locals.businessId);
    locals.featureModes = await loadAppFeatureModes(db, locals.businessId);

    return {
      success: true,
      message: 'Feature Matrix saved.'
    };
  }
};
