import { dev } from '$app/env';

type D1 = App.RuntimeEnv['DB'];

export const LIABILITY_AGREEMENT_KEY = 'terms_of_service';
export const LIABILITY_AGREEMENT_VERSION = '2026-12-18';

export async function hasAcceptedCurrentTerms(db: D1, userId: string) {
	const row = await db.prepare(`SELECT 1 AS accepted FROM business_users bu
		JOIN legal_agreements a ON a.business_id = bu.business_id AND a.user_id = bu.user_id
		WHERE bu.user_id = ? AND a.agreement_key = ? AND a.agreement_version = ? LIMIT 1`)
		.bind(userId, LIABILITY_AGREEMENT_KEY, LIABILITY_AGREEMENT_VERSION).first<{ accepted: number }>();
	return Boolean(row);
}
let legalAgreementSchemaEnsured = false;

export async function ensureLegalAgreementSchema(db: D1) {
	if (!dev) {
		legalAgreementSchemaEnsured = true;
		return;
	}
	if (legalAgreementSchemaEnsured) return;

	await db
		.prepare(
			`
      CREATE TABLE IF NOT EXISTS legal_agreements (
        id TEXT PRIMARY KEY,
        business_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        agreement_key TEXT NOT NULL,
        agreement_version TEXT NOT NULL,
        accepted_at INTEGER NOT NULL,
        acceptance_source TEXT NOT NULL DEFAULT 'register',
        ip_address TEXT,
        user_agent TEXT,
        created_at INTEGER NOT NULL
      )
    `
		)
		.run();

	await db
		.prepare(
			`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_legal_agreements_unique
      ON legal_agreements (
        business_id,
        user_id,
        agreement_key,
        agreement_version
      )
    `
		)
		.run();
	legalAgreementSchemaEnsured = true;
}

export async function recordLegalAgreementAcceptance(
	db: D1,
	args: {
		businessId: string;
		userId: string;
		agreementKey: string;
		agreementVersion: string;
		acceptedAt: number;
		acceptanceSource: string;
		ipAddress?: string | null;
		userAgent?: string | null;
	}
) {
	await ensureLegalAgreementSchema(db);
	await prepareLegalAgreementAcceptance(db, args).run();
}

export function prepareLegalAgreementAcceptance(
	db: D1,
	args: Parameters<typeof recordLegalAgreementAcceptance>[1],
	auditId: string | null = null
) {
	return db
		.prepare(
			`
      INSERT OR IGNORE INTO legal_agreements (
        id,
        business_id,
        user_id,
        agreement_key,
        agreement_version,
        accepted_at,
        acceptance_source,
        ip_address,
        user_agent,
        created_at
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE ? IS NULL OR EXISTS (SELECT 1 FROM account_audit_logs WHERE id = ?)
    `
		)
		.bind(
			crypto.randomUUID(),
			args.businessId,
			args.userId,
			args.agreementKey.trim().toLowerCase().slice(0, 80),
			args.agreementVersion.trim().slice(0, 32),
			args.acceptedAt,
			args.acceptanceSource.trim().toLowerCase().slice(0, 48),
			String(args.ipAddress ?? '').trim().slice(0, 128) || null,
			String(args.userAgent ?? '').trim().slice(0, 240) || null,
			args.acceptedAt,
			auditId,
			auditId
		);
}
