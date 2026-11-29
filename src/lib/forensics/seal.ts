// Confidentiality for stored procurement documents.
//
// A proposal, an RFP and a debrief can carry source selection information, a
// competitor's protected material or an offeror's commercial strategy. Those
// documents are sealed with AES-256-GCM before they reach SQLite, so a copy of
// the database file (a backup, a support bundle, a stolen disk) does not read
// as text. AAD binds every blob to its tenant, document and key generation, so
// a ciphertext moved into another tenant's row or another document's row fails
// authentication instead of decrypting.
//
// The key lives in the environment, never in the database or the data
// directory. `FORENSICS_DOCUMENT_KEY_PREVIOUS` keeps sealed documents readable
// across a rotation; a new seal always uses the current key.

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { requireSecret } from "@/lib/guard";

const PREFIX = "f1";

export interface DocumentKey {
  kid: string;
  secret: string;
}

function keyId(secret: string): string {
  return Buffer.from(hkdfSync("sha256", secret, "quillon-key-salt", "quillon/forensics-key-id", 8)).toString("hex");
}

function purposeKey(secret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, "quillon-key-salt", "quillon/forensics-document", 32));
}

/** Current key first, then any rotated predecessors; all from the environment. */
export function documentKeys(): DocumentKey[] {
  const candidates = [process.env.FORENSICS_DOCUMENT_KEY, process.env.CONNECTORS_SECRET];
  const previous = [process.env.FORENSICS_DOCUMENT_KEY_PREVIOUS, process.env.CONNECTORS_SECRET_PREVIOUS];
  const current = requireSecret("FORENSICS_DOCUMENT_KEY", candidates);
  const keys: DocumentKey[] = [{ kid: keyId(current), secret: current }];
  for (const secret of previous) {
    if (!secret || !secret.trim()) continue;
    const trimmed = secret.trim();
    const id = keyId(trimmed);
    if (!keys.some((k) => k.kid === id)) keys.push({ kid: id, secret: trimmed });
  }
  return keys;
}

function aad(tenant: string, documentId: string, kid: string): Buffer {
  return Buffer.from(`${tenant}:${documentId}:${kid}`, "utf8");
}

/** Seal document text for one (tenant, document). */
export function sealText(tenant: string, documentId: string, text: string): string {
  const key = documentKeys()[0];
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", purposeKey(key.secret), iv);
  cipher.setAAD(aad(tenant, documentId, key.kid));
  const enc = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return [PREFIX, key.kid, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), enc.toString("base64url")].join(".");
}

/**
 * Open a sealed blob. A blob sealed under a retired key still opens while that
 * key is configured; a blob moved between tenants or documents does not.
 */
export function openText(tenant: string, documentId: string, sealed: string): string {
  const parts = sealed.split(".");
  if (parts.length !== 5 || parts[0] !== PREFIX) throw new Error("Sealed document has an unknown format.");
  const [, kid, ivPart, tagPart, dataPart] = parts;
  const keys = documentKeys();
  const key = keys.find((k) => {
    const id = Buffer.from(k.kid, "utf8");
    const want = Buffer.from(kid ?? "", "utf8");
    return id.length === want.length && timingSafeEqual(id, want);
  });
  if (!key) throw new Error("Sealed document was written with a key that is not configured; add it as FORENSICS_DOCUMENT_KEY_PREVIOUS.");
  const decipher = createDecipheriv("aes-256-gcm", purposeKey(key.secret), Buffer.from(ivPart ?? "", "base64url"));
  decipher.setAAD(aad(tenant, documentId, key.kid));
  decipher.setAuthTag(Buffer.from(tagPart ?? "", "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(dataPart ?? "", "base64url")), decipher.final()]).toString("utf8");
}

/** Random bytes used to overwrite a column before the row is removed. */
export function eraseOverwrite(bytes = 64): string {
  return randomBytes(bytes).toString("base64url");
}

/** True when the string looks sealed rather than like plaintext. */
export function isSealed(value: string): boolean {
  return value.startsWith(`${PREFIX}.`);
}
