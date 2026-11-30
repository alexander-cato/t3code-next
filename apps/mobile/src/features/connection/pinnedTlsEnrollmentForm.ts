// The enrollment command rejects larger inputs: 64 KiB of PEM, 128 KiB of base64 identity.
export const PINNED_TLS_CERTIFICATE_MAX_BYTES = 64 * 1024;
export const PINNED_TLS_IDENTITY_MAX_BYTES = 96 * 1024;

const CERTIFICATE_BLOCK = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----/g;

/** The pin is one public certificate. A key in the file means the wrong file was picked. */
export function isPinnedTlsCertificatePem(pem: string): boolean {
  return (
    pem.length <= PINNED_TLS_CERTIFICATE_MAX_BYTES &&
    !pem.includes("PRIVATE KEY-----") &&
    (pem.match(CERTIFICATE_BLOCK)?.length ?? 0) === 1
  );
}

/** PKCS#12 is a DER SEQUENCE (0x30), which base64 always starts with "M"; PEM text does not. */
export function isPinnedTlsIdentityBase64(base64: string): boolean {
  return (
    base64.startsWith("M") && base64.length <= Math.ceil(PINNED_TLS_IDENTITY_MAX_BYTES / 3) * 4
  );
}

export interface PinnedTlsEnrollmentDraft {
  readonly certificatePem: string | null;
  readonly identityBase64: string | null;
  readonly password: string;
  readonly pairingUrl: string;
}

export function pinnedTlsEnrollmentReady(draft: PinnedTlsEnrollmentDraft): boolean {
  return (
    draft.certificatePem !== null &&
    draft.identityBase64 !== null &&
    draft.password.length > 0 &&
    draft.pairingUrl.trim().length > 0
  );
}
