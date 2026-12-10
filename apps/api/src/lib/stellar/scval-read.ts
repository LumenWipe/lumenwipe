import { Address, xdr, scValToNative } from "@stellar/stellar-sdk";
import { CheckFailed } from "@/i18n/check-failed";
import { text } from "@/i18n/text";

export const CONTRACT_ID = /^C[A-Z2-7]{55}$/;

export function addressOf(val: xdr.ScVal): string | null {
  try {
    return val.type === "scvAddress" ? Address.fromScVal(val).toString() : null;
  } catch {
    return null;
  }
}

export function bigOf(val: xdr.ScVal): bigint | null {
  try {
    const native: unknown = scValToNative(val);
    if (typeof native === "bigint") return native;
    if (typeof native === "number" && Number.isSafeInteger(native)) return BigInt(native);
    return null;
  } catch {
    return null;
  }
}

/** No Stellar account may appear anywhere in a swap's arguments but as the account itself. */
export function collectAccounts(val: xdr.ScVal, account: string): void {
  switch (val.type) {
    case "scvAddress": {
      const addr = val.address;
      if (addr.type === "scAddressTypeAccount") {
        if (Address.fromScAddress(addr).toString() !== account) {
          throw new CheckFailed(text("check.namesOtherAccount"));
        }
      } else if (addr.type !== "scAddressTypeContract") {
        throw new CheckFailed(text("check.unverifiableAddress"));
      }
      return;
    }
    case "scvVec":
      for (const v of val.vec ?? []) collectAccounts(v, account);
      return;
    case "scvMap":
      for (const entry of val.map ?? []) {
        collectAccounts(entry.key, account);
        collectAccounts(entry.val, account);
      }
      return;
    default:
      return;
  }
}
