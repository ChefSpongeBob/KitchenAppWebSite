// Only lifecycle confirmation pages may override the normal post-login destination.
export function lifecycleReturnPath(value: string | null): string | null {
  if (!value || value.length > 700 || !value.startsWith('/') || value.startsWith('//')) return null;
  try {
    const url = new URL(value, 'https://lifecycle.invalid');
    if (url.origin !== 'https://lifecycle.invalid' || url.hash || !['/account-deletion', '/ownership-transfer'].includes(url.pathname)) return null;
    for (const [name, item] of url.searchParams) {
      if ((name === 'closure_after' && url.pathname !== '/account-deletion') ||
        !['request', 'transfer', 'business', 'code', 'completed', 'closure_after'].includes(name) || url.searchParams.getAll(name).length !== 1 ||
        !(name === 'code' ? /^[a-f0-9]{64}$/ : /^[a-zA-Z0-9_-]{1,128}$/).test(item)) return null;
    }
    return url.pathname + url.search;
  } catch { return null; }
}

export function lifecycleLoginQuery(url: { readonly searchParams: Pick<URLSearchParams, 'get'> }): string {
  if (url.searchParams.get('staff') === '1' || url.searchParams.get('invite')) return '';
  const path = lifecycleReturnPath(url.searchParams.get('lifecycle'));
  return path ? `&lifecycle=${encodeURIComponent(path)}` : '';
}
