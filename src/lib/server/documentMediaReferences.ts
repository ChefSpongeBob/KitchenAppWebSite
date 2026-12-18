// These are the app origins historically used for absolute document links.
export const DOCUMENT_MEDIA_APP_ORIGINS = [
  'https://criminiops.com',
  'https://criminikitchenappwebsite.pages.dev'
] as const;

// The value is a fixed SQL fragment supplied by our own queries, never user input.
export function documentMediaReferenceSql(value: 'candidate.value' | '?12', column: 'file_url' | 'source_file_url' | 'completed_i9_file_url' | 'sidebar_logo_url' = 'file_url') {
  return `(${column} IN (${[value, ...DOCUMENT_MEDIA_APP_ORIGINS.map(origin => `'${origin}' || ${value}`)].join(', ')}))`;
}
