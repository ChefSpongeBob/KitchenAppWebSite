export const SHARED_CONTENT_TERMS_MESSAGE = 'Please review and agree to the Terms of Service before sharing content.';

const sharedActions: Record<string, readonly string[]> = {
  '/admin': ['create_todo', 'create_reminder', 'save_employee_spotlight'],
  '/admin/announcements': ['save_announcement'],
  '/admin/vendors': ['create_vendor'],
  '/admin/creator': [
    'add_list_item', 'add_checklist_item', 'create_creator_category', 'create_checklist_category',
    'create_list_section', 'create_recipe', 'create_document', 'create_item_attachment'
  ],
  '/specials': ['save_specials'],
  '/tools/waste': ['default']
};

export function namedFormAction(url: URL) {
  for (const key of url.searchParams.keys()) {
    if (key.startsWith('/')) return key.slice(1);
  }
  return 'default';
}

export function isSharedContentForm(url: URL, method: string) {
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  return method.toUpperCase() === 'POST' &&
    (sharedActions[pathname]?.includes(namedFormAction(url)) ?? false);
}

export function isDocumentReplacementForm(url: URL, method: string) {
  return method.toUpperCase() === 'POST' && url.pathname.replace(/\/+$/, '') === '/admin/creator' &&
    namedFormAction(url) === 'update_document';
}

export function isBrandingUploadForm(url: URL, method: string) {
  return method.toUpperCase() === 'POST' && url.pathname.replace(/\/+$/, '') === '/admin/app-editor' &&
    namedFormAction(url) === 'save_branding';
}
