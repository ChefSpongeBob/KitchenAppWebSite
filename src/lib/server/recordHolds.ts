type DB = App.RuntimeEnv['DB'];

// Only internal, qualified column names may be interpolated; values stay bound.
export function workspaceExpiryAllowed(column: string) {
  if (!/^[a-z_][a-z_0-9]*\.business_id$/.test(column)) throw new Error('Invalid hold scope.');
  return `NOT EXISTS (SELECT 1 FROM privacy_record_holds expiry_hold
    WHERE expiry_hold.business_id = ${column} AND expiry_hold.scope = 'workspace' AND expiry_hold.released_at IS NULL)`;
}

export async function heldWorkspaceBusinesses(db: DB, businessIds: string[]) {
  const rows = await db.prepare(`SELECT DISTINCT business_id FROM privacy_record_holds
    WHERE business_id IN (SELECT value FROM json_each(?)) AND scope = 'workspace' AND released_at IS NULL`)
    .bind(JSON.stringify(businessIds)).all<{ business_id: string }>();
  return new Set(rows.results.map(row => row.business_id));
}
