import { stringify } from 'devalue';
import { hasAcceptedCurrentTerms } from '#lib/server/legal.ts';
import { isDocumentReplacementForm, isSharedContentForm, SHARED_CONTENT_TERMS_MESSAGE } from '#lib/sharedContentTerms.ts';

export async function sharedContentTermsFailure(db: App.RuntimeEnv['DB'], request: Request, url: URL, userId: string) {
  const newContent = isSharedContentForm(url, request.method);
  const possibleUpload = isDocumentReplacementForm(url, request.method);
  if ((!newContent && !possibleUpload) || await hasAcceptedCurrentTerms(db, userId)) return null;
  if (possibleUpload) {
    let form: FormData;
    try { form = await request.clone().formData(); } catch { return null; }
    const file = form.get('file');
    if (!(file instanceof File) || file.size === 0) return null;
  }
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
  const body = request.headers.get('x-sveltekit-action') === 'true'
    ? { type: 'failure', status: 428, data: stringify({ error: SHARED_CONTENT_TERMS_MESSAGE }) }
    : { error: SHARED_CONTENT_TERMS_MESSAGE };
  return new Response(JSON.stringify(body), { status: 428, headers });
}
