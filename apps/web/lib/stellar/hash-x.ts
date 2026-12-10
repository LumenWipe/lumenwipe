import { hash, StrKey } from "@stellar/stellar-sdk";
import type { Notice } from "@/lib/i18n/notice";
import { fromHex } from "@/lib/stellar/hex";
import { UserFacingError } from "@/lib/utils/user-facing-error";

/** Thrown when a user-supplied hash(x) preimage is malformed or does not hash to the
 *  signer's key. Its notice never carries the preimage. */
export class InvalidPreimageError extends UserFacingError {
  constructor(notice: Notice) {
    super(notice);
    this.name = "InvalidPreimageError";
  }
}

/**
 * Validates a hex-encoded hash(x) preimage against a hash(x) signer's key (its "X..." strkey,
 * which encodes sha256(preimage)) before it is ever handed to a signer. Never returns a
 * preimage that doesn't match - the caller must not apply one that wasn't returned here.
 * Mirrors the length bound the SDK's own `Transaction.signHashX` enforces (max 64 bytes).
 */
export function verifyHashXPreimage(preimageHex: string, signerKey: string): Uint8Array {
  const trimmed = preimageHex.trim();
  if (trimmed.length === 0 || !/^[0-9a-fA-F]+$/.test(trimmed) || trimmed.length % 2 !== 0) {
    throw new InvalidPreimageError({ key: "preimageNotHex" });
  }

  const preimage = fromHex(trimmed);
  if (preimage.length > 64) {
    throw new InvalidPreimageError({ key: "preimageTooLong" });
  }

  const digest = hash(preimage);
  if (StrKey.encodeSha256Hash(digest) !== signerKey) {
    throw new InvalidPreimageError({ key: "preimageMismatch" });
  }

  return preimage;
}
