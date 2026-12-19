// oxlint-disable effecttsgo/node-builtin-import -- Crypto utilities rely on node:crypto scrypt, timingSafeEqual, and Ed25519 keys.
// oxlint-disable effecttsgo/global-date -- JWT iat/exp checks, key creation timestamps, and JWKS cache TTL use wall-clock time.
// oxlint-disable effecttsgo/global-fetch -- Optional external OIDC issuer mode fetches remote discovery metadata.
import { oidcSubjectAccountId } from "@t3tools/shared/oidc";
import { normalizeRelayIssuer } from "@t3tools/shared/relayJwt";
import * as jose from "jose";
import * as NodeCrypto from "node:crypto";

import type { ConnectConfig } from "../config.ts";
import type { ConnectDatabase } from "../db.ts";

export type EdDsaPrivateKey = Awaited<ReturnType<typeof jose.importPKCS8>>;
export type EdDsaPublicKey = Awaited<ReturnType<typeof jose.importSPKI>>;

export interface SigningKeyMaterial {
  readonly purpose: string;
  readonly kid: string;
  readonly privateKeyPem: string;
  readonly publicKeyPem: string;
  readonly privateKey: EdDsaPrivateKey;
  readonly publicKey: EdDsaPublicKey;
  readonly publicJwk: jose.JWK;
}

export interface VerifiedClientPrincipal {
  readonly accountId: string;
  readonly subject: string;
  readonly issuer: string;
  readonly email?: string;
  readonly name?: string;
  readonly mode: "builtin_oidc" | "external_oidc";
}

export interface VerifiedDpopProof {
  readonly jkt: string;
  readonly jti: string;
}

export interface VerifiedDpopAccessToken {
  readonly userId: string;
  readonly jkt: string;
  readonly scopes: ReadonlyArray<string>;
}

export function sha256Hex(input: string | Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(input).digest("hex");
}

export function sha256Base64Url(input: string | Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(input).digest("base64url");
}

export function randomOpaqueToken(bytes = 32): string {
  return NodeCrypto.randomBytes(bytes).toString("base64url");
}

export function randomHex(bytes = 8): string {
  return NodeCrypto.randomBytes(bytes).toString("hex");
}

export function hashPassword(password: string): string {
  const normalized = password.normalize("NFKC");
  const salt = NodeCrypto.randomBytes(16).toString("hex");
  const derived = NodeCrypto.scryptSync(normalized, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt:16384:8:1:${salt}:${derived.toString("hex")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split(":");
  if (parts.length !== 6 || parts[0] !== "scrypt") {
    return false;
  }
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const salt = parts[4];
  const expectedHex = parts[5];
  if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p) || !salt || !expectedHex) {
    return false;
  }
  const expected = Buffer.from(expectedHex, "hex");
  const actual = await new Promise<Buffer>((resolve, reject) => {
    NodeCrypto.scrypt(
      password.normalize("NFKC"),
      salt,
      expected.byteLength,
      { N, r, p },
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
  return expected.byteLength === actual.byteLength && NodeCrypto.timingSafeEqual(expected, actual);
}

const ALLOWED_DPOP_ALGS = new Set(["EdDSA", "ES256", "ES384", "RS256", "PS256"]);

export class RelayCrypto {
  readonly config: ConnectConfig;
  readonly db: ConnectDatabase;
  readonly oidcSigningKey: SigningKeyMaterial;
  readonly cloudMintKey: SigningKeyMaterial;
  readonly dpopAccessKey: SigningKeyMaterial;

  private externalJwksCache: {
    readonly jwksUri: string;
    readonly fetchedAtMs: number;
    readonly resolver: ReturnType<typeof jose.createRemoteJWKSet>;
  } | null = null;

  private constructor(
    config: ConnectConfig,
    db: ConnectDatabase,
    keys: {
      readonly oidcSigningKey: SigningKeyMaterial;
      readonly cloudMintKey: SigningKeyMaterial;
      readonly dpopAccessKey: SigningKeyMaterial;
    },
  ) {
    this.config = config;
    this.db = db;
    this.oidcSigningKey = keys.oidcSigningKey;
    this.cloudMintKey = keys.cloudMintKey;
    this.dpopAccessKey = keys.dpopAccessKey;
  }

  static async create(config: ConnectConfig, db: ConnectDatabase): Promise<RelayCrypto> {
    const [oidcSigningKey, cloudMintKey, dpopAccessKey] = await Promise.all([
      loadOrCreateEd25519Key(db, "oidc_signing"),
      loadOrCreateEd25519Key(db, "cloud_mint"),
      loadOrCreateEd25519Key(db, "dpop_access"),
    ]);
    return new RelayCrypto(config, db, { oidcSigningKey, cloudMintKey, dpopAccessKey });
  }

  async signDpopAccessToken(input: {
    readonly userId: string;
    readonly localUserId?: string;
    readonly jkt: string;
    readonly scope: string;
    readonly ttlSec?: number;
  }): Promise<string> {
    const ttlSec = input.ttlSec ?? 600;
    const nowSec = Math.floor(Date.now() / 1_000);
    return new jose.SignJWT({
      scope: input.scope,
      cnf: { jkt: input.jkt },
      ...(input.localUserId ? { local_user_id: input.localUserId } : {}),
    })
      .setProtectedHeader({ alg: "EdDSA", typ: "at+jwt", kid: this.dpopAccessKey.kid })
      .setIssuer(this.config.publicUrl)
      .setAudience(this.config.publicUrl)
      .setSubject(input.userId)
      .setJti(NodeCrypto.randomUUID())
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + ttlSec)
      .sign(this.dpopAccessKey.privateKey);
  }

  async verifyDpopAccessToken(token: string): Promise<VerifiedDpopAccessToken | null> {
    try {
      const { payload } = await jose.jwtVerify(token, this.dpopAccessKey.publicKey, {
        algorithms: ["EdDSA"],
        typ: "at+jwt",
        issuer: this.config.publicUrl,
        audience: this.config.publicUrl,
        requiredClaims: ["sub", "exp"],
        clockTolerance: 30,
      });
      if (typeof payload.sub !== "string" || payload.sub.length === 0) {
        return null;
      }
      if (
        !this.config.externalOidcIssuer &&
        (typeof payload.local_user_id !== "string" || !this.db.findUserById(payload.local_user_id))
      ) {
        return null;
      }
      if (typeof payload.scope !== "string") {
        return null;
      }
      const cnf = payload.cnf;
      if (
        typeof cnf !== "object" ||
        cnf === null ||
        !("jkt" in cnf) ||
        typeof cnf.jkt !== "string" ||
        cnf.jkt.length === 0
      ) {
        return null;
      }
      const scopes = payload.scope
        .split(/\s+/u)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      return {
        userId: payload.sub,
        jkt: cnf.jkt,
        scopes,
      };
    } catch {
      return null;
    }
  }

  async verifyDpopProof(input: {
    readonly proof: string | undefined;
    readonly method: string;
    readonly url: string;
    readonly expectedThumbprint?: string;
    readonly expectedAccessToken?: string;
    readonly nowMs?: number;
  }): Promise<
    | { readonly ok: true; readonly proof: VerifiedDpopProof }
    | { readonly ok: false; readonly reason: string }
  > {
    if (!input.proof || input.proof.trim().length === 0) {
      return { ok: false, reason: "missing_dpop" };
    }
    try {
      const protectedHeader = jose.decodeProtectedHeader(input.proof);
      if (
        protectedHeader.typ !== "dpop+jwt" ||
        typeof protectedHeader.alg !== "string" ||
        !ALLOWED_DPOP_ALGS.has(protectedHeader.alg) ||
        typeof protectedHeader.jwk !== "object" ||
        protectedHeader.jwk === null
      ) {
        return { ok: false, reason: "invalid_dpop_header" };
      }
      const jwk = protectedHeader.jwk as jose.JWK;
      if ("d" in jwk || "p" in jwk || "q" in jwk) {
        return { ok: false, reason: "private_key_in_dpop_header" };
      }
      const verifyKey = await jose.importJWK(jwk, protectedHeader.alg);
      const { payload } = await jose.jwtVerify(input.proof, verifyKey, {
        algorithms: [protectedHeader.alg],
        typ: "dpop+jwt",
      });

      const htm = typeof payload.htm === "string" ? payload.htm.toUpperCase() : "";
      if (htm !== input.method.toUpperCase()) {
        return { ok: false, reason: "dpop_htm_mismatch" };
      }
      if (typeof payload.htu !== "string") {
        return { ok: false, reason: "dpop_htu_missing" };
      }
      const proofUrl = new URL(payload.htu);
      const expectedUrl = new URL(input.url);
      if (
        `${proofUrl.origin}${proofUrl.pathname}` !== `${expectedUrl.origin}${expectedUrl.pathname}`
      ) {
        return { ok: false, reason: "dpop_htu_mismatch" };
      }
      const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1_000);
      if (typeof payload.iat !== "number" || Math.abs(nowSec - payload.iat) > 300) {
        return { ok: false, reason: "dpop_iat_out_of_window" };
      }
      if (typeof payload.jti !== "string" || payload.jti.length === 0 || payload.jti.length > 256) {
        return { ok: false, reason: "dpop_jti_invalid" };
      }
      if (input.expectedAccessToken !== undefined) {
        const expectedAth = sha256Base64Url(input.expectedAccessToken);
        if (payload.ath !== expectedAth) {
          return { ok: false, reason: "dpop_ath_mismatch" };
        }
      }
      const jkt = await jose.calculateJwkThumbprint(jwk, "sha256");
      if (input.expectedThumbprint !== undefined && jkt !== input.expectedThumbprint) {
        return { ok: false, reason: "dpop_thumbprint_mismatch" };
      }
      const accepted = this.db.consumeDpopJti(payload.jti, nowSec + 300, nowSec);
      if (!accepted) {
        return { ok: false, reason: "dpop_jti_replayed" };
      }
      return { ok: true, proof: { jkt, jti: payload.jti } };
    } catch {
      return { ok: false, reason: "dpop_invalid" };
    }
  }

  async verifyClientBearerToken(token: string): Promise<VerifiedClientPrincipal | null> {
    if (this.config.externalOidcIssuer) {
      return this.verifyExternalOidcBearerToken(token, this.config.externalOidcIssuer);
    }
    try {
      const { payload } = await jose.jwtVerify(token, this.oidcSigningKey.publicKey, {
        algorithms: ["EdDSA"],
        typ: "at+jwt",
        issuer: this.config.publicUrl,
        audience: this.config.publicUrl,
        requiredClaims: ["sub", "exp"],
        clockTolerance: 30,
      });
      if (typeof payload.sub !== "string" || !this.db.findUserById(payload.sub)) {
        return null;
      }
      const issuer = normalizeRelayIssuer(this.config.publicUrl);
      return {
        accountId: oidcSubjectAccountId(issuer, payload.sub),
        subject: payload.sub,
        issuer,
        ...(typeof payload.email === "string" ? { email: payload.email } : {}),
        ...(typeof payload.name === "string" ? { name: payload.name } : {}),
        mode: "builtin_oidc",
      };
    } catch {
      return null;
    }
  }

  private async verifyExternalOidcBearerToken(
    token: string,
    externalIssuer: string,
  ): Promise<VerifiedClientPrincipal | null> {
    try {
      const audience = this.config.externalOidcAudience;
      if (!audience) return null;
      const jwks = await this.getExternalJwksResolver(externalIssuer);
      const { payload, protectedHeader } = await jose.jwtVerify(token, jwks, {
        issuer: [externalIssuer, `${externalIssuer}/`],
        audience,
        algorithms: [
          "RS256",
          "RS384",
          "RS512",
          "PS256",
          "PS384",
          "PS512",
          "ES256",
          "ES384",
          "ES512",
          "EdDSA",
        ],
        requiredClaims: ["sub", "iat", "exp"],
      });
      const tokenType = protectedHeader.typ?.toLowerCase();
      const isAccessToken =
        tokenType === "at+jwt" ||
        tokenType === "application/at+jwt" ||
        (tokenType === "jwt" && payload.typ === "Bearer");
      if (!isAccessToken || typeof payload.sub !== "string" || !payload.sub) {
        return null;
      }
      const normalizedIssuer = normalizeRelayIssuer(
        typeof payload.iss === "string" ? payload.iss : externalIssuer,
      );
      return {
        accountId: oidcSubjectAccountId(normalizedIssuer, payload.sub),
        subject: payload.sub,
        issuer: normalizedIssuer,
        ...(typeof payload.email === "string" ? { email: payload.email } : {}),
        ...(typeof payload.name === "string" ? { name: payload.name } : {}),
        mode: "external_oidc",
      };
    } catch {
      return null;
    }
  }

  private async getExternalJwksResolver(issuer: string) {
    const nowMs = Date.now();
    if (this.externalJwksCache && nowMs - this.externalJwksCache.fetchedAtMs < 60 * 60 * 1_000) {
      return this.externalJwksCache.resolver;
    }
    const res = await fetch(`${issuer}/.well-known/openid-configuration`);
    if (!res.ok) {
      throw new Error(`OIDC discovery failed (${res.status})`);
    }
    const metadata = (await res.json()) as { jwks_uri?: unknown };
    if (typeof metadata.jwks_uri !== "string") {
      throw new Error("External OIDC discovery document missing jwks_uri");
    }
    const resolver = jose.createRemoteJWKSet(new URL(metadata.jwks_uri));
    this.externalJwksCache = { jwksUri: metadata.jwks_uri, fetchedAtMs: nowMs, resolver };
    return resolver;
  }

  async signCloudMintJwt(typ: string, payload: jose.JWTPayload): Promise<string> {
    return new jose.SignJWT(payload)
      .setProtectedHeader({ alg: "EdDSA", typ })
      .sign(this.cloudMintKey.privateKey);
  }

  async verifyEnvironmentJwt(input: {
    readonly token: string;
    readonly publicKeyPem: string;
    readonly typ: string;
    readonly issuer: string;
    readonly audience: string;
  }): Promise<jose.JWTPayload | null> {
    try {
      const normalizedPem = input.publicKeyPem.replace(/\\n/gu, "\n").trim();
      const verifyKey = await jose.importSPKI(normalizedPem, "EdDSA");
      const { payload } = await jose.jwtVerify(input.token, verifyKey, {
        algorithms: ["EdDSA"],
        typ: input.typ,
        issuer: input.issuer,
        audience: input.audience,
        clockTolerance: 60,
      });
      if (typeof payload.jti !== "string" || typeof payload.exp !== "number") {
        return null;
      }
      return payload;
    } catch {
      return null;
    }
  }
}

async function loadOrCreateEd25519Key(
  db: ConnectDatabase,
  purpose: string,
): Promise<SigningKeyMaterial> {
  let row = db.getServerKey(purpose);
  if (!row) {
    const pair = NodeCrypto.generateKeyPairSync("ed25519", {
      publicKeyEncoding: { format: "pem", type: "spki" },
      privateKeyEncoding: { format: "pem", type: "pkcs8" },
    });
    const kid = sha256Base64Url(pair.publicKey).slice(0, 16);
    row = {
      purpose,
      kid,
      private_key_pem: pair.privateKey,
      public_key_pem: pair.publicKey,
      created_at: new Date().toISOString(),
    };
    db.insertServerKey(row);
  }
  const privateKey = await jose.importPKCS8(row.private_key_pem, "EdDSA");
  const publicKey = await jose.importSPKI(row.public_key_pem, "EdDSA");
  const jwk = await jose.exportJWK(publicKey);
  const publicJwk: jose.JWK = {
    ...jwk,
    kid: row.kid,
    use: "sig",
    alg: "EdDSA",
  };
  return {
    purpose: row.purpose,
    kid: row.kid,
    privateKeyPem: row.private_key_pem,
    publicKeyPem: row.public_key_pem,
    privateKey,
    publicKey,
    publicJwk,
  };
}
