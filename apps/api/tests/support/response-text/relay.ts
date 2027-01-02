import { HttpException, Logger } from "@nestjs/common";
import {
  Account,
  Address,
  Asset,
  Keypair,
  Memo,
  Networks,
  Operation,
  Transaction,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import { FeeBumpController } from "@/fee-bump/fee-bump.controller";
import { SponsorshipBudget } from "@/fee-bump/sponsorship-budget";
import { MediatorSigningService } from "@/mediator/mediator-signing.service";
import { NetworkPipe } from "@/common/pipes/network.pipe";
import { GAddressPipe } from "@/common/pipes/g-address.pipe";
import type { AccountReaderPort, ExchangeRegistryPort, MediatorKeyProvider } from "@/common/ports";
import type { Network } from "@/config/networks";
import type { RegistryEntry } from "@/lib/exchange-registry";
import { LiveReadError } from "@/lib/stellar/live-trustline";
import { xlmToStroops } from "@/lib/utils/amounts";
import { AccountNotFoundError } from "@/lib/utils/errors";

/** Deterministic keys: the co-signed and fee-bumped envelopes are recorded byte for byte. */
const keypair = (n: number): Keypair => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));

const MEDIATOR = keypair(70);
const OTHER_MEDIATOR = keypair(71);
const FEE_ACCOUNT = keypair(72);
const USER = keypair(73).publicKey();
const DEST = keypair(74).publicKey();
const TEXT_EXCHANGE = keypair(75).publicKey();
const ID_EXCHANGE = keypair(76).publicKey();
const DIRECT_EXCHANGE = keypair(77).publicKey();
const CONTRACT = Address.contract(Buffer.alloc(32, 78)).toString();
const NOW = new Date("2026-01-01T00:00:00.000Z");
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);
const BOUNDS = { minTime: 0, maxTime: NOW_SECONDS + 60 };
const MEMO_LABEL = "The destination's memo requirement";
const SEQUENCE_LABEL = "The account to sponsor";

const ENTRIES: RegistryEntry[] = [
  {
    address: TEXT_EXCHANGE,
    name: "Text Exchange",
    domain: "text.example",
    requiresMediator: true,
    requiresMemo: true,
    memoType: "text",
  },
  {
    address: ID_EXCHANGE,
    name: "Id Exchange",
    domain: "id.example",
    requiresMediator: true,
    requiresMemo: true,
    memoType: "id",
  },
  {
    address: DIRECT_EXCHANGE,
    name: "Direct Exchange",
    domain: "direct.example",
    requiresMediator: false,
    requiresMemo: false,
    memoType: "text",
  },
];

const REGISTRY: ExchangeRegistryPort = {
  lookup: (address) => ENTRIES.find((e) => e.address === address) ?? null,
  isFresh: () => true,
  requiresMediator: (address) => ENTRIES.some((e) => e.address === address && e.requiresMediator),
};

interface Keys {
  keypair: Keypair | null;
  configuredPublic: string;
}

interface Reads {
  balance?: string | Error;
  memoRequired?: boolean | Error;
}

const USABLE: Keys = { keypair: MEDIATOR, configuredPublic: MEDIATOR.publicKey() };

function mediatorService(keys: Keys = USABLE, reads: Reads = {}): MediatorSigningService {
  const provider: MediatorKeyProvider = {
    keypair: () => keys.keypair,
    configuredPublicKey: () => keys.configuredPublic,
  };
  const accounts = {
    readNativeBalance: async () => {
      const balance = reads.balance ?? "50.0000400";
      if (balance instanceof Error) throw balance;
      return { nativeBalanceLumens: balance };
    },
    readMergedAccount: async () => {
      const balance = reads.balance ?? "50.0000400";
      if (balance instanceof AccountNotFoundError) return null;
      if (balance instanceof Error) throw balance;
      return { sequence: 1n, balanceStroops: BigInt(xlmToStroops(balance)) };
    },
    readMemoRequired: async () => {
      const required = reads.memoRequired ?? false;
      if (required instanceof Error) throw required;
      return required;
    },
  } as unknown as AccountReaderPort;
  return new MediatorSigningService(provider, REGISTRY, () => NOW, accounts);
}

function forward(destination = TEXT_EXCHANGE, amount = "50.0000000"): xdr.Operation {
  return Operation.payment({
    source: MEDIATOR.publicKey(),
    destination,
    asset: Asset.native(),
    amount,
  });
}

function relayXdr(
  opts: {
    ops?: xdr.Operation[];
    memo?: Memo;
    timebounds?: { minTime: number; maxTime: number } | null;
  } = {}
): string {
  const builder = new TransactionBuilder(new Account(USER, "1"), {
    fee: "200",
    networkPassphrase: Networks.TESTNET,
    ...(opts.timebounds === null ? {} : { timebounds: opts.timebounds ?? BOUNDS }),
  });
  const ops = opts.ops ?? [
    Operation.accountMerge({ destination: MEDIATOR.publicKey() }),
    forward(),
  ];
  for (const op of ops) builder.addOperation(op);
  builder.addMemo(opts.memo ?? Memo.text("deposit-4411"));
  if (opts.timebounds === null) builder.setTimeout(0);
  return builder.build().toXDR();
}

function forwardTo(destination: string, memo: Memo): string {
  return relayXdr({
    ops: [Operation.accountMerge({ destination: MEDIATOR.publicKey() }), forward(destination)],
    memo,
  });
}

async function outcome(call: () => unknown): Promise<unknown> {
  try {
    return { status: 200, body: await call() };
  } catch (e) {
    if (e instanceof HttpException) return { status: e.getStatus(), body: e.getResponse() };
    throw e;
  }
}

async function withEnv<T>(vars: Record<string, string | undefined>, run: () => Promise<T>) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const set = (values: Record<string, string | undefined>): void => {
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  set(vars);
  try {
    return await run();
  } finally {
    set(saved);
  }
}

function sign(
  transaction: string | undefined,
  service: MediatorSigningService = mediatorService(),
  env: Record<string, string | undefined> = {}
): Promise<unknown> {
  return withEnv({ MEDIATOR_FORWARD_ENABLED: undefined, ...env }, () =>
    outcome(() => service.sign("testnet", transaction === undefined ? {} : { transaction }))
  );
}

function check(address: string, reads: Reads = {}, keys: Keys = USABLE): Promise<unknown> {
  return outcome(() => mediatorService(keys, reads).checkDestination("testnet", address));
}

function sponsorXdr(
  opts: {
    ops?: xdr.Operation[];
    fee?: string;
    timebounds?: { minTime: number; maxTime: number } | null;
  } = {}
): string {
  const builder = new TransactionBuilder(new Account(USER, "1"), {
    fee: opts.fee ?? "0",
    networkPassphrase: Networks.TESTNET,
    ...(opts.timebounds === null ? {} : { timebounds: opts.timebounds ?? BOUNDS }),
  });
  for (const op of opts.ops ?? [Operation.accountMerge({ destination: DEST })]) {
    builder.addOperation(op);
  }
  if (opts.timebounds === null) builder.setTimeout(0);
  return builder.build().toXDR();
}

function sponsor(
  body: { transaction?: string },
  options: {
    network?: Network;
    budget?: SponsorshipBudget;
    sequences?: (address: string) => Promise<bigint | null>;
    env?: Record<string, string | undefined>;
  } = {}
): Promise<unknown> {
  const headers: Record<string, string> = {};
  const controller = new FeeBumpController(
    options.budget ?? new SponsorshipBudget(),
    () => NOW,
    options.sequences ?? (async () => 1n)
  );
  return withEnv(
    {
      FEE_ACCOUNT_SECRET_TESTNET: FEE_ACCOUNT.secret(),
      FEE_ACCOUNT_SECRET_MAINNET: undefined,
      FEE_SPONSORSHIP_ENABLED: undefined,
      ...options.env,
    },
    async () => {
      const result = await outcome(() =>
        controller.sponsor(
          options.network ?? "testnet",
          body,
          { apiKeyLabel: "relay-key" },
          { setHeader: (k, v) => (headers[k] = v) }
        )
      );
      return Object.keys(headers).length > 0 ? { ...(result as object), headers } : result;
    }
  );
}

function exhausted(scope: "source" | "key" | "total"): SponsorshipBudget {
  const ample = 10n ** 12n;
  return new SponsorshipBudget({
    perSource: scope === "source" ? 0n : ample,
    perKey: scope === "key" ? 0n : ample,
    total: scope === "total" ? 0n : ample,
  });
}

/**
 * Every text the relay co-signature and the fee sponsor answer with: each refusal of
 * `mediator/sign` (every distinct message per code), each answer of `mediator/check`, and each
 * refusal of `fee-bump/sponsor`, as the route emits it.
 */
export const RELAY_TEXT_SCENARIOS: Record<string, () => unknown> = {
  "relay.sign.paused": () =>
    sign(relayXdr(), mediatorService(), { MEDIATOR_FORWARD_ENABLED: "false" }),
  "relay.sign.notConfigured": () =>
    sign(relayXdr(), mediatorService({ keypair: null, configuredPublic: "" })),
  "relay.sign.keyMismatch": async () => {
    const original = Logger.prototype.error;
    Logger.prototype.error = () => undefined;
    try {
      return await sign(
        relayXdr(),
        mediatorService({ keypair: OTHER_MEDIATOR, configuredPublic: MEDIATOR.publicKey() })
      );
    } finally {
      Logger.prototype.error = original;
    }
  },
  "relay.sign.missingTransaction": () => sign(undefined),
  "relay.sign.invalidXdr": () => sign("not xdr"),
  "relay.sign.structure": async () => [
    await sign(relayXdr({ ops: [Operation.accountMerge({ destination: MEDIATOR.publicKey() })] })),
    await sign(
      relayXdr({
        ops: [
          Operation.accountMerge({ destination: MEDIATOR.publicKey() }),
          forward(TEXT_EXCHANGE, "0.5000000"),
        ],
      })
    ),
  ],
  "relay.sign.unbounded": () => sign(relayXdr({ timebounds: null })),
  "relay.sign.tooLong": () =>
    sign(relayXdr({ timebounds: { minTime: 0, maxTime: NOW_SECONDS + 100_000 } })),
  "relay.sign.expired": () =>
    sign(relayXdr({ timebounds: { minTime: 0, maxTime: NOW_SECONDS - 1 } })),
  "relay.sign.memoRequiredByRegistry": () => sign(forwardTo(TEXT_EXCHANGE, Memo.none())),
  "relay.sign.memoRequiredByAccount": () =>
    sign(forwardTo(DEST, Memo.none()), mediatorService(USABLE, { memoRequired: true })),
  "relay.sign.hashMemoToExchange": () => sign(forwardTo(TEXT_EXCHANGE, Memo.hash("00".repeat(32)))),
  "relay.sign.wrongMemoType": () => sign(forwardTo(ID_EXCHANGE, Memo.text("deposit-4411"))),
  "relay.sign.hashMemoToAccount": () =>
    sign(
      forwardTo(DEST, Memo.hash("00".repeat(32))),
      mediatorService(USABLE, { memoRequired: true })
    ),
  "relay.sign.memoReadFailed": () =>
    sign(
      forwardTo(DEST, Memo.none()),
      mediatorService(USABLE, { memoRequired: new LiveReadError(MEMO_LABEL) })
    ),
  "relay.sign.mergedAccountMissing": () =>
    sign(relayXdr(), mediatorService(USABLE, { balance: new AccountNotFoundError(USER) })),
  "relay.sign.forwardExceedsBalance": () =>
    sign(relayXdr(), mediatorService(USABLE, { balance: "10.0000000" })),
  "relay.sign.balanceChanged": () =>
    sign(relayXdr(), mediatorService(USABLE, { balance: "1000.0000000" })),
  "relay.sign.cosigned": () => sign(relayXdr()),
  "relay.check.exchange": () => check(TEXT_EXCHANGE),
  "relay.check.directExchange": () => check(DIRECT_EXCHANGE),
  "relay.check.unavailable": () =>
    check(TEXT_EXCHANGE, {}, { keypair: null, configuredPublic: "" }),
  "relay.check.missingAccount": () => check(DEST, { balance: new AccountNotFoundError(DEST) }),
  "relay.check.memoRequired": () => check(DEST, { memoRequired: true }),
  "relay.check.mergeable": () => check(DEST),
  "relay.check.memoReadFailed": () => check(DEST, { memoRequired: new LiveReadError(MEMO_LABEL) }),
  "relay.check.invalidParams": async () => [
    await outcome(() => new NetworkPipe("Invalid network").transform("nope")),
    await outcome(() => new GAddressPipe("invalid_address", "Invalid address").transform("nope")),
    await outcome(() => new GAddressPipe("invalid_address", "Invalid address").transform(CONTRACT)),
  ],
  "relay.sponsor.paused": () =>
    sponsor({ transaction: sponsorXdr() }, { env: { FEE_SPONSORSHIP_ENABLED: "false" } }),
  "relay.sponsor.notConfigured": () =>
    sponsor({ transaction: sponsorXdr() }, { network: "mainnet" }),
  "relay.sponsor.missingTransaction": () => sponsor({}),
  "relay.sponsor.invalidXdr": () => sponsor({ transaction: "not xdr" }),
  "relay.sponsor.feeBumpEnvelope": () => {
    const inner = TransactionBuilder.fromXDR(sponsorXdr(), Networks.TESTNET) as Transaction;
    const wrapped = TransactionBuilder.buildFeeBumpTransaction(
      keypair(79),
      "200",
      inner,
      Networks.TESTNET
    );
    return sponsor({ transaction: wrapped.toXDR() });
  },
  "relay.sponsor.innerFee": () => sponsor({ transaction: sponsorXdr({ fee: "100" }) }),
  "relay.sponsor.unbounded": () => sponsor({ transaction: sponsorXdr({ timebounds: null }) }),
  "relay.sponsor.tooLong": () =>
    sponsor({
      transaction: sponsorXdr({ timebounds: { minTime: 0, maxTime: NOW_SECONDS + 100_000 } }),
    }),
  "relay.sponsor.expired": () =>
    sponsor({ transaction: sponsorXdr({ timebounds: { minTime: 0, maxTime: NOW_SECONDS - 1 } }) }),
  "relay.sponsor.operationNotCovered": () =>
    sponsor({
      transaction: sponsorXdr({ ops: [Operation.manageData({ name: "k", value: "v" })] }),
    }),
  "relay.sponsor.otherAccount": () =>
    sponsor({
      transaction: sponsorXdr({
        ops: [Operation.accountMerge({ destination: DEST, source: DEST })],
      }),
    }),
  "relay.sponsor.sequenceReadFailed": () =>
    sponsor(
      { transaction: sponsorXdr() },
      {
        sequences: async () => {
          throw new LiveReadError(SEQUENCE_LABEL);
        },
      }
    ),
  "relay.sponsor.missingAccount": () =>
    sponsor({ transaction: sponsorXdr() }, { sequences: async () => null }),
  "relay.sponsor.notNextTransaction": () =>
    sponsor({ transaction: sponsorXdr() }, { sequences: async () => 5n }),
  "relay.sponsor.budgetExhausted": async () => [
    await sponsor({ transaction: sponsorXdr() }, { budget: exhausted("source") }),
    await sponsor({ transaction: sponsorXdr() }, { budget: exhausted("key") }),
    await sponsor({ transaction: sponsorXdr() }, { budget: exhausted("total") }),
  ],
  "relay.sponsor.sponsored": () => sponsor({ transaction: sponsorXdr() }),
};
