import type { AccountSigner } from "@/types/account";
import type { Locale } from "@/lib/i18n/locale";
import { EXECUTE } from "@/lib/i18n/messages/app/execute";

/**
 * Whether a key can sign for the account, read from the account's signer list. A key listed with
 * weight 0 adds nothing to any threshold, so it cannot sign either.
 */
export type SignerStanding =
  { kind: "signer"; weight: number } | { kind: "zero-weight" } | { kind: "not-signer" };

export function signerStanding(key: string, signers: readonly AccountSigner[]): SignerStanding {
  const listed = signers.find((s) => s.key === key);
  if (!listed) return { kind: "not-signer" };
  return listed.weight > 0 ? { kind: "signer", weight: listed.weight } : { kind: "zero-weight" };
}

/** The standing as the signing screen states it, against the weight the close needs when that is
 *  known. */
export function signerStandingText(
  standing: SignerStanding,
  requiredWeight: number | null,
  locale: Locale
): string {
  const T = EXECUTE[locale].standing;
  switch (standing.kind) {
    case "signer":
      if (requiredWeight === null) return T.listed;
      return standing.weight >= requiredWeight
        ? T.alone
        : T.together(standing.weight, requiredWeight);
    case "zero-weight":
      return T.zeroWeight;
    case "not-signer":
      return T.notSigner;
  }
}
