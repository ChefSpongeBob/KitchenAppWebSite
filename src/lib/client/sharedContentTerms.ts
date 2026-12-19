type AgreementRequester = () => Promise<boolean>;

let requester: AgreementRequester | null = null;

export function installSharedContentAgreement(handler: AgreementRequester) {
  requester = handler;
  return () => { if (requester === handler) requester = null; };
}

export async function requestSharedContentAgreement() {
  return requester ? requester() : false;
}
