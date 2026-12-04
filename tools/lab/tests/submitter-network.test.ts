import { describe, expect, test } from "bun:test";
import { closeSync, fstatSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Account,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  rpc,
} from "@stellar/stellar-sdk";
import type { SubmitterConfig } from "../src/config";
import { parseConfig } from "../src/config";
import { LabRefusal, checkoutRoot } from "../src/home";
import {
  RpcChain,
  assertTestnetPassphrases,
  simulationReason,
  type SubmitterRpc,
} from "../src/submitter/chain";
import { createSubmitterKey, requireTestnet, submitterOptions } from "../src/submitter/command";
import { GateRefusal, gateFee } from "../src/submitter/gates";

function provider(passphrase: string): SubmitterRpc {
  return {
    getNetwork: async () => ({ passphrase, protocolVersion: "30" }),
    getLatestLedger: async () =>
      ({ sequence: 100, protocolVersion: "30" }) as rpc.Api.GetLatestLedgerResponse,
  } as unknown as SubmitterRpc;
}

describe("the submitter runs on testnet only", () => {
  test("--network must be testnet, with no default", () => {
    expect(() => requireTestnet(undefined)).toThrow(/no default/);
    expect(() => requireTestnet("")).toThrow(/no default/);
    expect(() => requireTestnet("mainnet")).toThrow(/testnet only/);
    expect(() => requireTestnet("futurenet")).toThrow(LabRefusal);
    expect(requireTestnet("testnet")).toBe("testnet");
  });

  test("every provider must report testnet's passphrase", () => {
    expect(() => assertTestnetPassphrases([Networks.TESTNET, Networks.TESTNET])).not.toThrow();
    expect(() => assertTestnetPassphrases([Networks.TESTNET, Networks.PUBLIC])).toThrow(
      /provider 2 is not on testnet/
    );
    expect(() => assertTestnetPassphrases([])).toThrow(LabRefusal);
  });

  test("a mainnet provider is refused even when --network testnet was given", async () => {
    const chain = new RpcChain([provider(Networks.TESTNET), provider(Networks.PUBLIC)]);
    await expect(chain.assertTestnet()).rejects.toThrow(/not on testnet/);
    const ok = new RpcChain([provider(Networks.TESTNET)]);
    expect(await ok.assertTestnet()).toEqual({ protocolVersion: 30, latestLedger: 100 });
  });

  test("a failed simulation is reported by its host error code only", () => {
    expect(
      simulationReason("HostError: Error(Contract, #3000)\n\nEvent log (newest first): ...")
    ).toBe("Error(Contract, #3000)");
    expect(simulationReason("something else entirely")).toBe("the simulation failed");
  });
});

describe("RpcChain.wait", () => {
  const source = Keypair.random().publicKey();
  const tx = new TransactionBuilder(new Account(source, "5"), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.bumpSequence({ bumpTo: "0" }))
    .setTimeout(30)
    .build();

  function never(sequence: string) {
    const calls = { polls: 0 };
    const p = {
      getTransaction: async () => {
        calls.polls += 1;
        return { status: rpc.Api.GetTransactionStatus.NOT_FOUND };
      },
      getAccount: async () => new Account(source, sequence),
    } as unknown as SubmitterRpc;
    return { chain: new RpcChain([p], async () => {}), calls };
  }

  test("a transaction whose sequence another one used is reported as dropped", async () => {
    const { chain, calls } = never("6");
    expect(await chain.wait(tx, "h")).toBeNull();
    expect(calls.polls).toBe(3);
  });

  test("a source that no longer exists, as after a merge, is not taken for a drop", async () => {
    const p = {
      getTransaction: async () => ({ status: rpc.Api.GetTransactionStatus.NOT_FOUND }),
      getAccount: async () => {
        throw new Error(`Account not found: ${source}`);
      },
    } as unknown as SubmitterRpc;
    await expect(new RpcChain([p], async () => {}).wait(tx, "h")).rejects.toThrow(/did not land/);
  });

  test("a transaction whose sequence is still free is waited for", async () => {
    const { chain } = never("5");
    await expect(chain.wait(tx, "h")).rejects.toThrow(/did not land/);
  });
});

describe("submitter options", () => {
  const destination = Keypair.random().publicKey();
  const submitter = Keypair.random().publicKey();
  const config = (over: Partial<SubmitterConfig> = {}): SubmitterConfig => ({
    ...parseConfig(JSON.stringify({ submitter: { destinations: [destination] } }), "/lab")
      .submitter,
    ...over,
  });

  test("defaults: two public testnet providers, budgets and caps", () => {
    const c = config();
    expect(c.rpc).toHaveLength(2);
    expect(c.secretFile).toBe("/lab/keys/submitter.secret");
    const options = submitterOptions(c, { destination }, submitter);
    expect(options.budgets.floatCap).toBe(1_000_000_000n);
    expect(options.feeCaps).toEqual({ plain: 500_000n, persistent: 3_000_000n });
    expect(options.channels).toBe(3);
  });

  test("the default plain cap passes the most a plain call was charged on testnet, and no more", () => {
    const { feeCaps } = submitterOptions(config(), { destination }, submitter);
    expect(() => gateFee(335_589n, "plain", feeCaps)).not.toThrow();
    expect(() => gateFee(500_001n, "plain", feeCaps)).toThrow(GateRefusal);
  });

  test("the destination must be valid, not the submitter, and on the allowlist", () => {
    expect(() => submitterOptions(config(), {}, submitter)).toThrow(/--destination/);
    expect(() => submitterOptions(config(), { destination: "GNOPE" }, submitter)).toThrow(
      /not a valid/
    );
    expect(() =>
      submitterOptions(config({ destinations: [submitter] }), { destination: submitter }, submitter)
    ).toThrow(/submitter itself/);
    expect(() =>
      submitterOptions(config(), { destination: Keypair.random().publicKey() }, submitter)
    ).toThrow(/allowlist/);
  });

  test("the float cap can be lowered, never raised above the lab's cap", () => {
    expect(
      submitterOptions(config({ floatCapXlm: 30 }), { destination }, submitter).budgets.floatCap
    ).toBe(300_000_000n);
    expect(() =>
      submitterOptions(config({ floatCapXlm: 101 }), { destination }, submitter)
    ).toThrow(LabRefusal);
  });

  test("refuses a provider that is not https", () => {
    expect(() =>
      parseConfig(JSON.stringify({ submitter: { rpc: ["http://rpc.example"] } }), "/lab")
    ).toThrow(/https/);
  });
});

describe("createSubmitterKey", () => {
  test("writes a new key readable by its owner only, and never over an existing one", () => {
    const dir = mkdtempSync(join(tmpdir(), "lab-submitter-"));
    try {
      const path = join(dir, "keys", "submitter.secret");
      const publicKey = createSubmitterKey(path);
      const fd = openSync(path, "r");
      try {
        expect(fstatSync(fd).mode & 0o777).toBe(0o600);
        expect(Keypair.fromSecret(readFileSync(fd, "utf8").trim()).publicKey()).toBe(publicKey);
      } finally {
        closeSync(fd);
      }
      expect(() => createSubmitterKey(path)).toThrow(/already exists/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("refuses a path inside the checkout", () => {
    expect(() =>
      createSubmitterKey(join(checkoutRoot(), "tools", "lab", "submitter.secret"))
    ).toThrow(/outside the repository checkout/);
  });
});
