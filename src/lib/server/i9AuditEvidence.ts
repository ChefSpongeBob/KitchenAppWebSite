import { decryptSensitiveJsonPayload, encryptSensitiveJsonPayload } from '#lib/server/sensitive.ts';

type Env = Partial<App.RuntimeEnv> | undefined;
export type I9UploadEvidence = {
  actorId: string; actorName: string; actorEmail: string; action: 'employee_i9_direct_uploaded';
  documentId: string; createdAt: number; sha256: string;
};
type I9ActorEvidence = {
  actorId: string; actorName: string; actorEmail: string; action: string; createdAt: number; metadata: string;
};

export const i9ActorIdentitySql = `SELECT json_array(COALESCE(display_name, ''), COALESCE(email, '')) FROM users WHERE id = ?`;

const context = (businessId: string, userId: string, auditId: string) => ({
  businessId, userId, recordScope: 'i9_upload_audit', recordType: auditId
});
const actorContext = (businessId: string, userId: string, auditId: string) => ({
  businessId, userId, recordScope: 'i9_actor_audit', recordType: auditId
});

export async function prepareI9ActorEvidence(db: App.RuntimeEnv['DB'], env: Env, businessId: string, userId: string,
  actorId: string, auditId: string, action: string, createdAt: number, metadata: string) {
  const row = await db.prepare(`SELECT (${i9ActorIdentitySql}) AS proof`).bind(actorId).first<{ proof: string | null }>();
  if (!row?.proof) throw new Error('I-9 audit actor unavailable.');
  const [actorName, actorEmail] = JSON.parse(row.proof) as [string, string];
  if (typeof actorName !== 'string' || typeof actorEmail !== 'string' || !actorEmail) throw new Error('I-9 audit actor unavailable.');
  const evidence: I9ActorEvidence = { actorId, actorName, actorEmail, action, createdAt, metadata };
  const encrypted = await encryptSensitiveJsonPayload(env, evidence, actorContext(businessId, userId, auditId));
  return { proof: row.proof, encrypted: JSON.stringify({ kind: 'actor', encrypted_payload: encrypted.encryptedPayload,
    payload_iv: encrypted.payloadIv, key_version: encrypted.keyVersion, encryption_algorithm: encrypted.encryptionAlgorithm }) };
}

export async function encryptI9UploadEvidence(env: Env, businessId: string, userId: string,
  auditId: string, evidence: I9UploadEvidence) {
  const encrypted = await encryptSensitiveJsonPayload(env, evidence, context(businessId, userId, auditId));
  return JSON.stringify({ encrypted_payload: encrypted.encryptedPayload, payload_iv: encrypted.payloadIv,
    key_version: encrypted.keyVersion, encryption_algorithm: encrypted.encryptionAlgorithm });
}

export async function decryptI9UploadEvidence(env: Env, businessId: string, userId: string,
  auditId: string, value: string) {
  const encrypted = JSON.parse(value) as { encrypted_payload: string; payload_iv: string;
    key_version: string; encryption_algorithm: string };
  const data = await decryptSensitiveJsonPayload(env, encrypted, context(businessId, userId, auditId));
  if (!data || typeof data.actorId !== 'string' || !data.actorId || typeof data.actorName !== 'string' ||
      typeof data.actorEmail !== 'string' || !data.actorEmail || data.action !== 'employee_i9_direct_uploaded' ||
      typeof data.documentId !== 'string' || !data.documentId || !Number.isSafeInteger(data.createdAt) ||
      typeof data.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(data.sha256)) throw new Error('Invalid I-9 audit evidence.');
  return data as I9UploadEvidence;
}

export async function readI9AuditIdentity(env: Env, businessId: string, userId: string, auditId: string,
  value: string, action: string, actorId: string | null, createdAt: number, metadata: string) {
  const envelope = JSON.parse(value) as { kind?: string; encrypted_payload: string; payload_iv: string;
    key_version: string; encryption_algorithm: string };
  if (envelope.kind === undefined) {
    const upload = await decryptI9UploadEvidence(env, businessId, userId, auditId, value);
    const details = JSON.parse(metadata) as { recordId?: unknown };
    if (upload.action !== action || upload.createdAt !== createdAt || upload.documentId !== details.recordId ||
        (actorId !== null && upload.actorId !== actorId)) throw new Error('Invalid I-9 audit evidence.');
    return { actorId: upload.actorId, actorName: upload.actorName, actorEmail: upload.actorEmail, upload };
  }
  if (envelope.kind !== 'actor') throw new Error('Invalid I-9 audit evidence.');
  const actor = await decryptSensitiveJsonPayload<I9ActorEvidence>(env, envelope, actorContext(businessId, userId, auditId));
  if (!actor || typeof actor.actorId !== 'string' || !actor.actorId || typeof actor.actorName !== 'string' ||
      typeof actor.actorEmail !== 'string' || !actor.actorEmail || actor.action !== action || actor.createdAt !== createdAt ||
      actor.metadata !== metadata || (actorId !== null && actor.actorId !== actorId)) throw new Error('Invalid I-9 audit evidence.');
  return { actorId: actor.actorId, actorName: actor.actorName, actorEmail: actor.actorEmail, upload: null };
}

export async function sha256File(file: File) {
  // The upload action limits files to 15 MiB; Workers streams the digest without retaining a second copy.
  const DigestStream = (crypto as typeof crypto & { DigestStream?: new (algorithm: string) =>
    WritableStream<Uint8Array> & { digest: Promise<ArrayBuffer> } }).DigestStream;
  let digest: ArrayBuffer;
  if (DigestStream) {
    const stream = new DigestStream('SHA-256');
    await file.stream().pipeTo(stream);
    digest = await stream.digest;
  } else {
    digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  }
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
