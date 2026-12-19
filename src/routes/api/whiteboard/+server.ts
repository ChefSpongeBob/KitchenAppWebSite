import { json, type RequestHandler } from '@sveltejs/kit';
import { ensureTenantSchema } from '#lib/server/tenant.ts';
import { normalizePlainTextInput } from '#lib/server/inputSanitizer.ts';
import { hasAcceptedCurrentTerms } from '#lib/server/legal.ts';
import { SHARED_CONTENT_TERMS_MESSAGE } from '#lib/sharedContentTerms.ts';

type WhiteboardRow = {
  id: string;
  content: string;
  votes: number;
};
const TENANT_WHITEBOARD_CACHE_CONTROL = 'private, max-age=15, stale-while-revalidate=30';

function scopedBusinessId(locals: App.Locals) {
  return String(locals.businessId ?? '').trim();
}

export const GET: RequestHandler = async ({ url, locals }) => {
  const db = locals.env.DB;
  if (!db) return json({ error: 'D1 DB binding is missing' }, { status: 503 });
  await ensureTenantSchema(db);
  const businessId = scopedBusinessId(locals);
  if (!businessId) return json({ error: 'Workspace required.' }, { status: 401 });
  const requestedLimit = Number(url.searchParams.get('limit') ?? 100);
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(100, Math.floor(requestedLimit)))
    : 100;

  const result = await db
        .prepare(
          `
          SELECT p.id, p.content, p.votes
          FROM whiteboard_posts p
          LEFT JOIN whiteboard_review r ON r.post_id = p.id AND r.business_id = p.business_id
          WHERE COALESCE(r.status, 'approved') = 'approved'
            AND p.business_id = ?
            AND NOT EXISTS (SELECT 1 FROM whiteboard_review mismatched
              WHERE mismatched.post_id = p.id AND mismatched.business_id IS NOT p.business_id)
          ORDER BY p.votes DESC, p.created_at DESC
          LIMIT ?
        `
        )
        .bind(businessId, limit)
        .all<WhiteboardRow>();

  return json(result.results ?? [], {
    headers: { 'cache-control': TENANT_WHITEBOARD_CACHE_CONTROL }
  });
};

export const POST: RequestHandler = async ({ request, locals }) => {
  const db = locals.env.DB;
  if (!db) return json({ error: 'D1 DB binding is missing' }, { status: 503 });
  await ensureTenantSchema(db);
  const businessId = scopedBusinessId(locals);
  if (!businessId) return json({ error: 'Workspace required.' }, { status: 401 });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const payload = (body ?? {}) as Record<string, unknown>;
  const action = String(payload.action ?? '');

  if (action === 'upvote') {
    if (!locals.userId) {
      return json({ error: 'Login required to vote.' }, { status: 401 });
    }

    const id = String(payload.id ?? '');
    if (!id) return json({ error: 'Missing id' }, { status: 400 });
    const post = await db.prepare(`SELECT p.id FROM whiteboard_posts p
      LEFT JOIN whiteboard_review r ON r.post_id = p.id AND r.business_id = p.business_id
      WHERE p.id = ? AND p.business_id = ? AND COALESCE(r.status, 'approved') = 'approved'
        AND NOT EXISTS (SELECT 1 FROM whiteboard_review mismatched
          WHERE mismatched.post_id = p.id AND mismatched.business_id IS NOT p.business_id)`)
      .bind(id, businessId).first();
    if (!post) return json({ error: 'Idea not found.' }, { status: 404 });

    const existingVote = await db
      .prepare(
        `
        SELECT post_id
        FROM whiteboard_votes
        WHERE post_id = ? AND user_id = ? AND business_id = ?
        LIMIT 1
        `
      )
      .bind(id, locals.userId, businessId)
      .first<{ post_id: string }>();

    if (existingVote) {
      const current = await db
        .prepare(
          `
          SELECT id, content, votes
          FROM whiteboard_posts
          WHERE id = ? AND business_id = ?
          `
        )
        .bind(id, businessId)
        .first<WhiteboardRow>();
      return json({ ...current, alreadyVoted: true }, { status: 409 });
    }

    const now = Math.floor(Date.now() / 1000);

    const results = await db.batch([db
      .prepare(
        `
        INSERT INTO whiteboard_votes (post_id, user_id, created_at, business_id)
        SELECT p.id, ?, ?, p.business_id FROM whiteboard_posts p
        LEFT JOIN whiteboard_review r ON r.post_id = p.id AND r.business_id = p.business_id
        WHERE p.id = ? AND p.business_id = ? AND COALESCE(r.status, 'approved') = 'approved'
          AND NOT EXISTS (SELECT 1 FROM whiteboard_review mismatched
            WHERE mismatched.post_id = p.id AND mismatched.business_id IS NOT p.business_id)
        ON CONFLICT(post_id, user_id) DO NOTHING
        `
      )
      .bind(locals.userId, now, id, businessId),

    db
      .prepare(
        `
        UPDATE whiteboard_posts
        SET votes = votes + 1, updated_at = ?
        WHERE id = ? AND business_id = ? AND changes() = 1
      `
      )
      .bind(now, id, businessId)
    ]);

    const updated = await db
      .prepare(
        `
        SELECT id, content, votes
        FROM whiteboard_posts
        WHERE id = ? AND business_id = ?
      `
      )
      .bind(id, businessId)
      .first<WhiteboardRow>();

    if (!updated) return json({ error: 'Idea not found.' }, { status: 404 });
    if (!results[0].meta.changes) return json({ ...updated, alreadyVoted: true }, { status: 409 });
    return json(updated);
  }

  if (action === 'add') {
    if (!locals.userId) {
      return json({ error: 'Login required.' }, { status: 401 });
    }
    try {
      if (!await hasAcceptedCurrentTerms(db, locals.userId)) {
        return json({ error: SHARED_CONTENT_TERMS_MESSAGE }, { status: 428 });
      }
    } catch {
      return json({ error: 'Terms are temporarily unavailable. Please try again.' }, { status: 503 });
    }
    const content = normalizePlainTextInput(String(payload.content ?? ''), { maxLength: 240 });
    if (!content) return json({ error: 'Missing content' }, { status: 400 });

    const now = Math.floor(Date.now() / 1000);
    const id = crypto.randomUUID();

    await db.batch([db
      .prepare(
        `
        INSERT INTO whiteboard_posts (id, content, votes, created_by, created_at, updated_at, business_id)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `
      )
      .bind(id, content, locals.userRole === 'admin' ? 1 : 0, locals.userId ?? null, now, now, businessId),

    db
      .prepare(
        `
        INSERT OR REPLACE INTO whiteboard_review (post_id, status, reviewed_by, reviewed_at, business_id)
        VALUES (?, ?, ?, ?, ?)
      `
      )
      .bind(id, locals.userRole === 'admin' ? 'approved' : 'pending', locals.userRole === 'admin' ? locals.userId ?? null : null, now, businessId)
    ]);

    return json({
      id,
      content,
      votes: locals.userRole === 'admin' ? 1 : 0,
      status: locals.userRole === 'admin' ? 'approved' : 'pending'
    });
  }

  return json({ error: 'Unknown action' }, { status: 400 });
};
