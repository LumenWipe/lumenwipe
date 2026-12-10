import { describe, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import { VARIAL_ID } from "@creit-tech/stellar-wallets-kit/modules/varial";
import { NOTICE_MODULES } from "@/lib/i18n/messages/app/notices";
import { noticeText, type Notice } from "@/lib/i18n/notice";
import { verifyHashXPreimage } from "@/lib/stellar/hash-x";
import { verifyPreAuthTxHash } from "@/lib/stellar/pre-auth-tx";
import { WalletSigningError } from "@/lib/stellar/signer";
import {
  REVOKE_ALLOWANCE_VERIFICATION_ERROR_CODES,
  RevokeAllowanceVerificationError,
  verifyRevokeAllowanceTransaction,
  type RevokeAllowanceExpectation,
} from "@/lib/stellar/verify-revoke-allowance";
import { closeFailureMessage, toUserMessage } from "@/lib/utils/user-error";

const WEB = join(import.meta.dir, "..", "..");

describe("the notice modules", () => {
  test("no key is in two of them", () => {
    const seen = new Map<string, string>();
    const twice: string[] = [];
    for (const [name, module] of Object.entries(NOTICE_MODULES)) {
      expect(Object.keys(module.es).sort()).toEqual(Object.keys(module.en).sort());
      for (const key of Object.keys(module.en)) {
        if (seen.has(key)) twice.push(`${key}: ${seen.get(key)} and ${name}`);
        seen.set(key, name);
      }
    }
    expect(twice).toEqual([]);
  });

  test("a notice of parts is worded sentence by sentence", () => {
    const notice: Notice = {
      parts: [{ key: "noNewSent" }, { key: "safeToRetry" }, { text: "From the API." }],
    };
    expect(noticeText(notice, "en")).toBe(
      "No new transaction was sent. It is safe to retry. From the API."
    );
    expect(noticeText(notice, "es")).toBe(
      "No se envió ninguna transacción nueva. Es seguro reintentar. From the API."
    );
  });
});

interface RevokeVector {
  name: string;
  verdict: "accept" | "reject";
  nowSeconds: number;
  input: { unsignedXdr: string; networkPassphrase: string; expected: RevokeAllowanceExpectation };
  error?: { class: string; code: string; message: string };
}

const VECTORS: RevokeVector[] = JSON.parse(
  readFileSync(
    new URL("../../../../packages/verify/vectors/revoke-allowance-v1.json", import.meta.url),
    "utf8"
  )
).vectors;

describe("the allowance anchor's refusals", () => {
  const rejects = VECTORS.filter(
    (v) => v.verdict === "reject" && v.error?.class === "RevokeAllowanceVerificationError"
  );

  test("the vectors cover every refusal code", () => {
    expect([...new Set(rejects.map((v) => v.error!.code))].sort()).toEqual(
      [...REVOKE_ALLOWANCE_VERIFICATION_ERROR_CODES].sort()
    );
  });

  for (const vector of rejects) {
    test(`${vector.name}: reads as the verifier wrote it in English, and in Spanish`, () => {
      const { unsignedXdr, networkPassphrase, expected } = vector.input;
      let thrown: unknown = null;
      try {
        verifyRevokeAllowanceTransaction(
          unsignedXdr,
          networkPassphrase,
          expected,
          vector.nowSeconds
        );
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(RevokeAllowanceVerificationError);
      const notice = toUserMessage(thrown, "execute");
      expect("key" in notice).toBe(true);
      expect(noticeText(notice, "en")).toBe((thrown as Error).message);
      expect(noticeText(notice, "en")).toBe(vector.error!.message);
      const spanish = noticeText(notice, "es");
      expect(spanish).not.toBe(vector.error!.message);
      expect(spanish.length).toBeGreaterThan(0);
    });
  }

  test("every code the verifier can give is worded in both languages", () => {
    for (const code of REVOKE_ALLOWANCE_VERIFICATION_ERROR_CODES) {
      const message =
        code === "revoke_operation_count"
          ? "This transaction has 3 operations; a revocation has exactly one."
          : "x";
      const notice = toUserMessage(new RevokeAllowanceVerificationError(code, message), "execute");
      expect("key" in notice, code).toBe(true);
      for (const locale of ["en", "es"] as const) {
        expect(typeof noticeText(notice, locale), `${code} ${locale}`).toBe("string");
        expect(noticeText(notice, locale).length, `${code} ${locale}`).toBeGreaterThan(0);
      }
    }
  });

  test("a count the verifier words some other way is shown as it was written", () => {
    const err = new RevokeAllowanceVerificationError("revoke_operation_count", "Too many.");
    expect(toUserMessage(err, "execute")).toEqual({ text: "Too many." });
  });
});

// A notice that arrived worded is shown in whatever language it arrived in. Each place that makes
// one is named here, with what it carries; any other is a sentence the dictionary should hold.
const WORDED: Record<string, Record<string, number>> = {
  // The Notice type itself.
  "lib/i18n/notice.ts": { "{ text: string }": 1 },
  // A Tailwind theme key, not a notice.
  "lib/utils/cn.ts": { "{ text: TYPE_SCALE }": 1 },
  // A receipt group's item: an asset code, not a sentence.
  "lib/receipt/groups.ts": { "{ text: code }": 1 },
  // The API's own message (apiErrorText, a 400 or 422 answer); the message of a revocation count
  // the verifier worded some other way; a TxSubmitError's message; and the failure the API's
  // transaction lookup reported (CloseTransactionFailedError).
  "lib/utils/user-error.ts": {
    "{ text: message }": 1,
    "{ text: apiMessage }": 1,
    "{ text: err.message }": 3,
  },
  // The plan's hard blockers, the API's own messages.
  "lib/plan/refresh-plan.ts": { "{ text: blocked }": 1 },
  // The close verifier's refusal of a cosign request, worded by verify.ts.
  "lib/cosign/station-checks.ts": { "{ text: err.message }": 1 },
  // The final plan's hard blockers, the API's own messages.
  "components/plan/PlanView.tsx": { "{ text: proceedBlockersError }": 1 },
  // The API's own message for an API keys request, in either of its envelope shapes.
  "lib/integrator/client.ts": { "{ text: error }": 1, "{ text: message }": 1 },
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

test("a worded notice is made only at the named places", () => {
  const found: Record<string, Record<string, number>> = {};
  for (const file of ["app", "components", "hooks", "lib"].flatMap((d) =>
    sourceFiles(join(WEB, d))
  )) {
    for (const match of readFileSync(file, "utf8").matchAll(/\{\s*text:\s*[^,{};]+?\s*\}/g)) {
      const sites = (found[relative(WEB, file)] ??= {});
      sites[match[0]] = (sites[match[0]] ?? 0) + 1;
    }
  }
  expect(found).toEqual(WORDED);
});

describe("no key or preimage reaches a notice", () => {
  // A placeholder in a secret key's shape, never a valid one.
  const secret = `S${"Q".repeat(55)}`;
  const preimage = "ab".repeat(32);

  test("an error that carries one is worded without it", () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    const errors: unknown[] = [
      new WalletSigningError(-1, VARIAL_ID, `failed for ${secret} ${preimage}`),
      new Error(`${secret} ${preimage}`),
      new TypeError(`fetch ${secret}`),
    ];
    for (const run of [
      () => verifyHashXPreimage(preimage, StrKey.encodeSha256Hash(Buffer.alloc(32))),
      () => verifyHashXPreimage(`${preimage}zz`, StrKey.encodeSha256Hash(Buffer.alloc(32))),
      () => verifyPreAuthTxHash(secret, Networks.TESTNET, Keypair.random().publicKey()),
    ]) {
      try {
        run();
      } catch (err) {
        errors.push(err);
      }
    }
    try {
      for (const err of errors) {
        for (const notice of [
          toUserMessage(err, "execute"),
          toUserMessage(err, "wallet"),
          closeFailureMessage(err, "refused", [], true, true),
        ]) {
          for (const text of [
            JSON.stringify(notice),
            noticeText(notice, "en"),
            noticeText(notice, "es"),
          ]) {
            expect(text).not.toContain(secret);
            expect(text).not.toContain(preimage);
          }
        }
      }
    } finally {
      errorSpy.mockRestore();
    }
  });
});
