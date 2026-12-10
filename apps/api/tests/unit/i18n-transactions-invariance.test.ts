import { describe, expect, test } from "bun:test";
import type { CloseTransaction } from "@lumenwipe/types";
import { TRANSACTIONS_TEXT_SCENARIOS } from "../support/response-text/transactions";
import { inLanguage, respondIn } from "../support/request-context";

const BUILDS = [
  "transactions.summary.close",
  "transactions.summary.everyAction",
  "transactions.summary.split",
  "transactions.summary.normalizeFirst",
  "transactions.summary.mediator",
  "transactions.summary.mediatorCleanup",
  "transactions.summary.tokenTransfer",
  "transactions.summary.soroswap",
  "transactions.summary.xbull",
];

interface Built {
  status: number;
  body: { planHash: string; transactions: CloseTransaction[] };
}

/** What a signer and a hash depend on: everything a round answers except its summary text. */
function signed(built: Built): unknown {
  return {
    status: built.status,
    planHash: built.body.planHash,
    transactions: built.body.transactions.map((t) => ({
      xdr: t.xdr,
      sourceSequence: t.sourceSequence,
      validUntilLedger: t.validUntilLedger,
      networkPassphrase: t.networkPassphrase,
      covers: t.covers,
      needsSponsoredFee: t.needsSponsoredFee,
      operations: t.intent.operations,
    })),
  };
}

function rounds(value: unknown): Built[] {
  return (Array.isArray(value) ? value : [value]) as Built[];
}

describe("what close/transactions builds is the same in every language", () => {
  for (const name of BUILDS) {
    test(`${name}: the XDR, plan hash, sequence and ledger bound`, async () => {
      const run = TRANSACTIONS_TEXT_SCENARIOS[name]!;
      const english = rounds(await respondIn("en", run));
      const spanish = rounds(await respondIn("es", run));
      for (const built of english) {
        expect(built.status).toBe(200);
        expect(built.body.transactions.length).toBeGreaterThan(0);
        for (const t of built.body.transactions) expect(t.xdr.length).toBeGreaterThan(0);
      }
      expect(spanish.map(signed)).toEqual(english.map(signed));
      expect(spanish[0]!.body.transactions[0]!.intent.summary).not.toBe(
        english[0]!.body.transactions[0]!.intent.summary
      );
    });
  }
});

describe("nothing the close builds or refuses reads the request's language", () => {
  for (const [name, run] of Object.entries(TRANSACTIONS_TEXT_SCENARIOS)) {
    test(name, async () => {
      const english = JSON.stringify(await inLanguage("en", async () => run()));
      expect(JSON.stringify(await inLanguage("es", async () => run()))).toBe(english);
    });
  }
});
