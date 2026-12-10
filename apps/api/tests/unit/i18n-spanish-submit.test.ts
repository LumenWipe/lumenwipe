import { describe, expect, test } from "bun:test";
import {
  Account,
  Keypair,
  Networks,
  Operation,
  TimeoutInfinite,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { CloseController } from "@/close/close.controller";
import { CloseService } from "@/close/close.service";
import {
  defaultClock,
  defaultCloseBuilder,
  defaultCloseReader,
  defaultExchangeRegistry,
  submitterFor,
} from "@/common/ports";
import { RESULT_CODE_TEXT } from "@/i18n/messages/submit";
import { english, render } from "@/i18n/text";
import { rpcErrorText, translateRpcError } from "@/lib/utils/errors";
import { inertStats } from "../support/close-controller";
import { respondIn } from "../support/request-context";
import { missingTransaction, sendResult, successfulTransaction } from "../support/rpc-fixtures";
import { fakeRpcServer } from "../support/rpc-server";
import { SUBMIT_TEXT_SCENARIOS } from "../support/response-text/submit";

/** Words that would only be there if an English fragment slipped into a Spanish sentence. */
const ENGLISH = /\b(?:the|of|and|with|your|this|that|to)\b/;

/** Refusals that name a request field, which stay English by design. */
const FIELD_MESSAGES = new Set([
  "A signed transaction envelope (signedXdr) is required.",
  "source must be a valid Stellar account address.",
  "destination must be a valid Stellar account address.",
  "hashes must be 1 to 20 distinct transaction hashes, comma-separated, each 64 hex characters.",
]);

function messages(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(messages);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    key === "message" && typeof item === "string" ? [item] : messages(item)
  );
}

function expectSpanish(text: string, englishText: string): void {
  expect(text, englishText).not.toBe(englishText);
  expect(text, englishText).not.toMatch(ENGLISH);
}

describe("submit, lookup, status and delivered read in Spanish", () => {
  for (const [name, run] of Object.entries(SUBMIT_TEXT_SCENARIOS)) {
    if (name === "submit.resultCodes.table") continue;
    test(name, async () => {
      const en = messages(await respondIn("en", run));
      const es = messages(await respondIn("es", run));
      expect(en.length).toBeGreaterThan(0);
      expect(es).toHaveLength(en.length);
      en.forEach((englishText, i) => {
        if (FIELD_MESSAGES.has(englishText)) expect(es[i]).toBe(englishText);
        else expectSpanish(es[i]!, englishText);
      });
    });
  }
});

describe("the result-code table", () => {
  const codes = Object.keys(RESULT_CODE_TEXT);

  test("names every code the network or the RPC status can report", () => {
    expect(codes).toHaveLength(86);
  });

  test("every code reads in Spanish, its English unchanged", () => {
    for (const code of codes) {
      const t = rpcErrorText(code);
      expect(english(t)).toBe(RESULT_CODE_TEXT[code]!.en);
      expect(translateRpcError(code)).toBe(RESULT_CODE_TEXT[code]!.en);
      expectSpanish(render(t, "es"), RESULT_CODE_TEXT[code]!.en);
    }
  });

  test("an unmapped or unknown code keeps the code itself inside the Spanish sentence", () => {
    const unmapped = new xdr.TransactionResult({
      feeCharged: 100n,
      result: xdr.TransactionResultResult.txBadSponsorship(),
      ext: xdr.TransactionResultExt.v0(),
    }).toXDR("base64");
    expect(render(rpcErrorText("FAILED", unmapped), "es")).toBe(
      "La transacción falló: tx bad sponsorship."
    );
    expect(render(rpcErrorText("not_a_code"), "es")).toBe(
      "Ocurrió un error inesperado (código: not_a_code)."
    );
  });

  test("a name the prototype carries is not a code", () => {
    expect(translateRpcError("constructor")).toBe(
      "An unexpected error occurred (code: constructor)."
    );
  });
});

const SOURCE_KEY = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));

function signedEnvelope(): string {
  const tx = new TransactionBuilder(new Account(SOURCE_KEY.publicKey(), "100"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.bumpSequence({ bumpTo: "101" }))
    .setTimeout(TimeoutInfinite)
    .build();
  tx.sign(SOURCE_KEY);
  return tx.toXDR();
}

/** The answer and the exact envelope the RPC provider was handed, for one submit. */
async function submitIn(
  language: string,
  outcome: "confirmed" | "rejected"
): Promise<{ sent: string[]; body: unknown }> {
  const sent: string[] = [];
  let reads = 0;
  const server = fakeRpcServer({
    getTransaction: async () => (reads++ === 0 ? missingTransaction() : successfulTransaction()),
    sendTransaction: async (tx) => {
      sent.push(tx.toEnvelope().toXDR("base64"));
      if (outcome === "confirmed") return sendResult("PENDING");
      return {
        ...sendResult("ERROR"),
        errorResult: new xdr.TransactionResult({
          feeCharged: 100n,
          result: xdr.TransactionResultResult.txBadAuth(),
          ext: xdr.TransactionResultExt.v0(),
        }),
      };
    },
  });
  const controller = new CloseController(
    new CloseService(
      inertStats(),
      defaultCloseReader,
      defaultCloseBuilder,
      submitterFor(() => server),
      defaultExchangeRegistry,
      defaultClock
    )
  );
  const body = await respondIn(language, () =>
    controller.submit("testnet", { signedXdr: signedEnvelope() }).catch((e: unknown) => e)
  );
  return { sent, body };
}

describe("what a submit sends is the same in every language", () => {
  test("a confirmed submit hands the provider the same bytes and answers the same", async () => {
    const en = await submitIn("en", "confirmed");
    const es = await submitIn("es", "confirmed");
    expect(en.sent).toHaveLength(1);
    expect(es).toEqual(en);
  });

  test("a rejected submit hands the provider the same bytes", async () => {
    const en = await submitIn("en", "rejected");
    const es = await submitIn("es", "rejected");
    expect(en.sent).toHaveLength(1);
    expect(es.sent).toEqual(en.sent);
  });
});
