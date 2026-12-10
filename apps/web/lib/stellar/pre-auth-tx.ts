import {
  FeeBumpTransaction,
  StrKey,
  TransactionBuilder,
  type Transaction,
} from "@stellar/stellar-sdk";
import type { Notice } from "@/lib/i18n/notice";
import { UserFacingError } from "@/lib/utils/user-facing-error";

/** Thrown when a user-supplied pre-authorized transaction is malformed or its hash does not
 *  match a pre-auth-tx signer's key. */
export class InvalidPreAuthTxError extends UserFacingError {
  constructor(notice: Notice) {
    super(notice);
    this.name = "InvalidPreAuthTxError";
  }
}

/**
 * Validates a user-pasted, already-authorized transaction against a pre-auth-tx signer's key
 * before it is ever submitted. A pre-auth-tx signer's key IS `StrKey.encodePreAuthTx(hash)` of
 * the one exact transaction it authorizes - there is no signature to check, only a hash match.
 * Never returns a transaction that doesn't match - the caller must not submit one that wasn't
 * returned here.
 */
export function verifyPreAuthTxHash(
  xdr: string,
  networkPassphrase: string,
  signerKey: string
): Transaction {
  let tx;
  try {
    tx = TransactionBuilder.fromXdr(xdr, networkPassphrase);
  } catch {
    throw new InvalidPreAuthTxError({ key: "preAuthInvalid" });
  }

  if (tx instanceof FeeBumpTransaction) {
    throw new InvalidPreAuthTxError({ key: "preAuthFeeBump" });
  }

  if (StrKey.encodePreAuthTx(tx.hash()) !== signerKey) {
    throw new InvalidPreAuthTxError({ key: "preAuthHashMismatch" });
  }

  return tx;
}
