import { expect, spyOn, test } from "bun:test";
import { readLiveCodeIdentity } from "@/lib/stellar/contract-instance";
import { readLiveCodes } from "../support/live-codes";
import {
  contractInstanceEntry,
  executableTagEntry,
  externalRefInstanceEntry,
  mockRpc,
} from "./fixtures/testnet-direct-read-helpers";

const WASM = "CDLYWB5CCSNOEXPGHSKYO4FW3R4XFQVI2HR2QC735YDVCSEQJABQDFXI";
const REFERENCE = "CAG5LRYQ5JVEUI5TEID72EYOVX44TTUJT5BQR2J6J77FH65PCCFAJDDH";
const UNTAGGED = "CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD";
const ABSENT = "CCS4AZ5ORM6VLLPJTJUFRNXWBMHOO3L5WHHRPL2ZMILE35ZDMQFHOQMJ";
const OWNER = "CDD3G6M2JSJLXBYLY4N6WLWVU2LB5UGPSKFO5ZV4M6BMYQY555Q6FA46";
const HASH = "46be48a3a3767b2f3e5fd8e5aba2f89a7f3d83ce6304ab5cf237ffebd5350657";
const OTHER_HASH = "7".repeat(64);

test("contracts read together get the code each would get alone, in one request and one for the tags", async () => {
  const rpc = mockRpc([
    contractInstanceEntry(WASM, HASH),
    externalRefInstanceEntry(REFERENCE, OWNER, "amm.constant"),
    externalRefInstanceEntry(UNTAGGED, OWNER, "amm.stable"),
    executableTagEntry(OWNER, "amm.constant", OTHER_HASH),
  ]);
  const contracts = [ABSENT, REFERENCE, WASM, UNTAGGED];
  const alone = await Promise.all(contracts.map((c) => readLiveCodeIdentity(rpc, c)));
  const read = spyOn(rpc, "getLedgerEntries");
  const together = await readLiveCodes(rpc, contracts);
  expect([...together]).toEqual(contracts.map((c, i) => [c, alone[i]!]));
  expect(alone.map((code) => code?.wasmHash ?? null)).toEqual([null, OTHER_HASH, HASH, null]);
  expect(read.mock.calls.map((keys) => keys.length)).toEqual([4, 2]);
});

test("contracts that hold their own code take one request", async () => {
  const rpc = mockRpc([contractInstanceEntry(WASM, HASH)]);
  const read = spyOn(rpc, "getLedgerEntries");
  expect([...(await readLiveCodes(rpc, [WASM, ABSENT]))]).toEqual([
    [WASM, { kind: "wasm", wasmHash: HASH }],
    [ABSENT, null],
  ]);
  expect(read).toHaveBeenCalledTimes(1);
});
