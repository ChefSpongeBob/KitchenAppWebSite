import type { Actions, PageServerLoad } from './$types';
import { error, redirect } from '@sveltejs/kit';
import { confirmHrMediaRead, readHrFileAuthority } from '#lib/server/hrFileWrites.ts';
import {
  loadAdminEmployeeProfile,
  loadEmployeeOnboarding,
  submitEmployeeOnboardingItem,
  submitEmployeeOnboardingPacket
} from '#lib/server/admin.ts';

export const load: PageServerLoad = async ({ locals, request }) => {
  if (!locals.userId || !locals.businessId || !locals.DB || !locals.sessionId) throw redirect(303, '/login');
  const authority = await readHrFileAuthority(locals.DB, locals.businessId, locals.userId, 'self', locals.userId);
  if (!authority) throw error(403, 'Employee onboarding access required.');

  const [user, profile, onboarding] = await Promise.all([
    locals.DB
      .prepare(`SELECT id, display_name, email FROM users WHERE id = ? LIMIT 1`)
      .bind(locals.userId)
      .first<{ id: string; display_name: string | null; email: string }>(),
    loadAdminEmployeeProfile(locals.DB, locals.userId, locals.businessId),
    loadEmployeeOnboarding(locals.DB, locals.userId, locals.businessId, {
      env: locals.env,
      actorUserId: locals.userId,
      actorSessionId: locals.sessionId,
      actorBusinessRole: locals.businessRole,
      actorPermissionTemplate: locals.businessPermissionTemplate,
      actorCapabilities: locals.businessCapabilities
    })
  ]);

  if (!user) throw redirect(303, '/login');
  const access = await confirmHrMediaRead(locals.DB, request, authority, {
    sessionId: locals.sessionId, targetUserId: locals.userId, action: 'employee_onboarding_page_read',
    condition: '1 = 1', values: [], metadata: { view: 'onboarding' }
  });
  if (access !== 'saved') throw error(access === 'changed' ? 409 : 503, 'Onboarding access changed or is unavailable.');
  return { user, profile, onboarding };
};

export const actions: Actions = {
  submit_item: ({ request, locals }) =>
    submitEmployeeOnboardingItem(request, locals, locals.env),
  submit_packet: ({ request, locals }) => submitEmployeeOnboardingPacket(request, locals)
};
