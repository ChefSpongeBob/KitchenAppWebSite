import { json, type RequestHandler } from '@sveltejs/kit';
import { registerPushDevice } from '#lib/server/pushNotifications.ts';
import { PUSH_REGISTRATION_ENABLED } from '#lib/pushAvailability.ts';

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.userId || !locals.businessId) {
    return json({ ok: false, error: 'Unauthorized.' }, { status: 401 });
  }
  if (!PUSH_REGISTRATION_ENABLED) {
    return json({ ok: false, error: 'Push notifications are not available yet.' }, {
      status: 503, headers: { 'cache-control': 'no-store' }
    });
  }
  const db = locals.DB;
  if (!db) {
    return json({ ok: false, error: 'Database unavailable.' }, { status: 503 });
  }

  const payload = (await request.json().catch(() => null)) as
    | {
        token?: string;
        platform?: string;
        deviceId?: string;
        appVersion?: string;
      }
    | null;

  const token = String(payload?.token ?? '').trim();
  if (!token) {
    return json({ ok: false, error: 'Missing token.' }, { status: 400 });
  }

  const registered = await registerPushDevice(db, {
    businessId: locals.businessId,
    userId: locals.userId,
    token,
    platform: payload?.platform,
    deviceId: payload?.deviceId,
    appVersion: payload?.appVersion,
    userAgent: request.headers.get('user-agent')
  });
  if (!registered) {
    return json({ ok: false, error: 'Push notifications are not enabled.' }, {
      status: 409, headers: { 'cache-control': 'no-store' }
    });
  }

  return json(
    { ok: true },
    {
      headers: {
        'cache-control': 'no-store'
      }
    }
  );
};
