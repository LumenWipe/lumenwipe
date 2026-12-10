import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { StrKey } from "@stellar/stellar-sdk";
import type { AccountState } from "@lumenwipe/types";
import { buildCloseTransactions } from "@/lib/close-api/build-transactions";
import { computePlanHash } from "@/lib/close-api/plan-response";
import { buildPlan } from "@/lib/stellar/tx-builder";
import { ALL_ON } from "@/config/kill-switches";
import * as rpcModule from "@/lib/stellar/rpc";
import * as networks from "@/config/networks";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { ledgerRpcServer, mirrorSnapshot } from "./fixtures/ledger-trustlines";
import { stubIssuance } from "./fixtures/issuance";
import { stubLedgerConfirmation } from "./fixtures/ledger-confirmation";
import { inLanguage } from "../support/request-context";

const SRC = resolve(import.meta.dir, "../../src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith(".ts") ? [path] : [];
  });
}

function filesUsing(pattern: RegExp): string[] {
  return sourceFiles(SRC)
    .filter((path) => pattern.test(readFileSync(path, "utf8")))
    .map((path) => relative(SRC, path))
    .sort();
}

describe("the locale is read only where a response is written", () => {
  test("only the request context, the interceptor and the error filters read it", () => {
    expect(filesUsing(/\bcurrentLocale\b/)).toEqual([
      "close/domain-error.filters.ts",
      "common/error-envelope.filter.ts",
      "common/request-context.ts",
      "i18n/localized-text.interceptor.ts",
    ]);
  });

  test("only the request context negotiates it", () => {
    expect(filesUsing(/\bnegotiateLocale\b/)).toEqual([
      "common/request-context.ts",
      "i18n/locale.ts",
    ]);
  });

  test("only the response boundary renders a message in a language", () => {
    const importsRenderer =
      /import\s*\{[^}]*\b(?:localize|render)\b[^}]*\}\s*from\s*"(?:@\/i18n|\.)\/(?:localize|text)"/;
    expect(filesUsing(importsRenderer)).toEqual([
      "close/domain-error.filters.ts",
      "common/error-envelope.filter.ts",
      "i18n/localize.ts",
      "i18n/localized-text.interceptor.ts",
    ]);
  });
});

const SOURCE = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1));
const DEST = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 2));
const ISSUER = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 3));

function account(): AccountState {
  return {
    address: SOURCE,
    network: "testnet",
    sequence: "100",
    nativeBalanceLumens: "50.0000000",
    dataEntries: [{ key: "k", value: "dg==" }],
    signers: [{ key: SOURCE, weight: 1, type: "ed25519_public_key" }],
    thresholds: { low: 0, med: 1, high: 1 },
    numSubEntries: 2,
    numSponsoring: 0,
    sponsoredBy: null,
    authImmutable: false,
    trustlines: [
      {
        asset: `USDC:${ISSUER}`,
        balance: "0.0000000",
        authorized: true,
        authorization: "authorized",
        clawbackEnabled: false,
        issuer: ISSUER,
        code: "USDC",
      },
    ],
    openOffers: [],
    poolShares: [],
    claimableBalances: [],
    subEntryMismatch: false,
    sponsoredEntries: [],
    sponsorshipEnumerationIncomplete: false,
    defiPositions: emptyDefiPositionsResult(SOURCE),
    defiPositionsWarnings: [],
  };
}

describe("what the close builds and hashes is the same in every language", () => {
  beforeEach(() => {
    stubIssuance();
    stubLedgerConfirmation();
    stubLedgerConfirmation();
    spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
      ledgerRpcServer(
        SOURCE,
        mirrorSnapshot(SOURCE, () => [])
      )
    );
    spyOn(rpcModule, "pinRpcProvider").mockImplementation(async () => ({
      endpoint: { url: "https://rpc.invalid", headers: {} },
      ledger: null,
    }));
    spyOn(networks, "getMediatorPublicKey").mockReturnValue(
      StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 9))
    );
  });

  afterEach(() => mock.restore());

  test("the plan and its hash", async () => {
    const planIn = (language: string) =>
      inLanguage(language, async () => {
        const state = account();
        return {
          plan: JSON.stringify(buildPlan(ALL_ON, state, false)),
          hash: computePlanHash({
            source: SOURCE,
            destination: DEST,
            decisions: [],
            sourceSequence: state.sequence,
          }),
        };
      });
    expect(await planIn("es")).toEqual(await planIn("en"));
  });

  test("the unsigned transactions, byte for byte", async () => {
    const buildIn = (language: string) =>
      inLanguage(language, async () => {
        const result = await buildCloseTransactions(ALL_ON, account(), DEST, {}, "testnet");
        return result.transactions.map((t) => t.xdr);
      });
    const english = await buildIn("en");
    expect(english.length).toBeGreaterThan(0);
    expect(await buildIn("es")).toEqual(english);
  });
});
