import { describe, expect, it } from "vite-plus/test";

import {
  isPinnedTlsCertificatePem,
  isPinnedTlsIdentityBase64,
  PINNED_TLS_IDENTITY_MAX_BYTES,
  pinnedTlsEnrollmentReady,
} from "./pinnedTlsEnrollmentForm";

const CERTIFICATE =
  "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIU\n-----END CERTIFICATE-----\n";
const KEY = "-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49\n-----END PRIVATE KEY-----\n";

describe("isPinnedTlsCertificatePem", () => {
  it("accepts a single public certificate", () => {
    expect(isPinnedTlsCertificatePem(CERTIFICATE)).toBe(true);
  });

  it("rejects a file that also holds a private key", () => {
    expect(isPinnedTlsCertificatePem(`${CERTIFICATE}${KEY}`)).toBe(false);
    expect(isPinnedTlsCertificatePem(KEY.replace("PRIVATE", "EC PRIVATE"))).toBe(false);
  });

  it("rejects a chain, since the pin is one certificate", () => {
    expect(isPinnedTlsCertificatePem(`${CERTIFICATE}${CERTIFICATE}`)).toBe(false);
  });

  it("rejects text without a certificate and oversized files", () => {
    expect(isPinnedTlsCertificatePem("not a certificate")).toBe(false);
    expect(isPinnedTlsCertificatePem(`${CERTIFICATE}${" ".repeat(64 * 1024)}`)).toBe(false);
  });
});

describe("isPinnedTlsIdentityBase64", () => {
  it("accepts DER and rejects PEM text picked by mistake", () => {
    expect(isPinnedTlsIdentityBase64("MIIJqQIBAzCCCW8G")).toBe(true);
    expect(isPinnedTlsIdentityBase64(btoa(KEY))).toBe(false);
  });

  it("rejects an identity larger than the enrollment accepts", () => {
    const limit = Math.ceil(PINNED_TLS_IDENTITY_MAX_BYTES / 3) * 4;
    expect(isPinnedTlsIdentityBase64(`M${"A".repeat(limit - 1)}`)).toBe(true);
    expect(isPinnedTlsIdentityBase64(`M${"A".repeat(limit)}`)).toBe(false);
  });
});

describe("pinnedTlsEnrollmentReady", () => {
  const ready = {
    certificatePem: CERTIFICATE,
    identityBase64: "MIIJ",
    password: "secret",
    pairingUrl: " https://t3.example.com/pair#token=abc ",
  };

  it("needs both files, the password, and the pairing link", () => {
    expect(pinnedTlsEnrollmentReady(ready)).toBe(true);
    expect(pinnedTlsEnrollmentReady({ ...ready, certificatePem: null })).toBe(false);
    expect(pinnedTlsEnrollmentReady({ ...ready, identityBase64: null })).toBe(false);
    expect(pinnedTlsEnrollmentReady({ ...ready, password: "" })).toBe(false);
    expect(pinnedTlsEnrollmentReady({ ...ready, pairingUrl: "  " })).toBe(false);
  });
});
