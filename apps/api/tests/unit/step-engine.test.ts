import { test, expect } from "bun:test";
import { Keypair } from "@stellar/stellar-sdk";
import { filterExistingClaimableBalances } from "@/lib/stellar/step-engine";
import { LiveReadError } from "@/lib/stellar/live-trustline";
import { ledgerEntries } from "./fixtures/ledger-trustlines";
import { getRpcServer } from "@/lib/stellar/rpc";
import type { ClaimableBalance } from "@lumenwipe/types";
import { fakeRpcServer } from "../support/rpc-server";

type RpcServer = ReturnType<typeof getRpcServer>;

const ACCOUNT = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();

function stubServer(getLedgerEntries: RpcServer["getLedgerEntries"]): RpcServer {
  return fakeRpcServer({ getLedgerEntries });
}

const BALANCE: ClaimableBalance = {
  id: `00000000${"c".repeat(64)}`,
  asset: `USDC:${ISSUER}`,
  amount: "1.0000000",
  sponsor: null,
  claimants: [{ destination: ACCOUNT, predicate: { type: "unconditional" } }],
};

test("filterExistingClaimableBalances › a failed read throws instead of assuming every balance exists", async () => {
  const server = stubServer(() => Promise.reject(new Error("rpc down")));
  await expect(filterExistingClaimableBalances([BALANCE], server)).rejects.toBeInstanceOf(
    LiveReadError
  );
});

test("filterExistingClaimableBalances › keeps only the balances the ledger still holds", async () => {
  const server = stubServer(ledgerEntries({}) as RpcServer["getLedgerEntries"]);
  expect(await filterExistingClaimableBalances([BALANCE], server)).toEqual([BALANCE]);
  const none = stubServer((async () => ({ latestLedger: 1, entries: [] })) as never);
  expect(await filterExistingClaimableBalances([BALANCE], none)).toEqual([]);
});
