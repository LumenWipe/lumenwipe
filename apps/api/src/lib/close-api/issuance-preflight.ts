import { HORIZON_BEHIND_RETRY_MS, HORIZON_CATCH_UP_MS } from "@/config/constants";
import { PATH_ROUTING_API_URLS, type Network } from "@/config/networks";
import { xlmToStroops } from "@/lib/utils/amounts";
import { horizonDepsFor } from "@/lib/stellar/account-state";
import { horizonPaginate, type HorizonDeps } from "@/lib/stellar/horizon-http";
import { pinnedHorizonSource } from "@/lib/stellar/provider-failover";
import { pause, resolveDeadline } from "@/lib/stellar/upstream-client";
import { ahead } from "@/lib/utils/ahead";
import { english, localized, text } from "@/i18n/text";

const ISSUANCE_PAGE_LIMIT = 200;
const ISSUANCE_MAX_ASSETS = 2_000;
const ISSUANCE_READ_POLICY = { maxRetries: 1, perAttemptMs: 4_000 } as const;

/** A failed read is not an answer: it must never be taken for "this account issues nothing". */
export class IssuerReadError extends Error {
  constructor() {
    const message = text("error.issuerRead");
    super(english(message));
    localized(this, { message });
    this.name = "IssuerReadError";
  }
}

export interface IssuanceSummary {
  /** Assets issued by the closing account with units still outstanding. */
  assetCount: number;
  /** Trustlines, claimable balances, pool and contract holdings across those assets. */
  holderCount: number;
}

export interface IssuanceDeps {
  horizon: (network: Network) => HorizonDeps;
}

export const defaultIssuanceDeps = (): IssuanceDeps => ({
  horizon: (network) => {
    const base: HorizonDeps = pinnedHorizonSource(network) ?? horizonDepsFor(network);
    return { ...base, client: { ...base.client, policy: ISSUANCE_READ_POLICY } };
  },
});

interface AssetStats {
  num_claimable_balances: number;
  num_liquidity_pools: number;
  num_contracts: number;
  accounts: Record<string, number>;
  balances: Record<string, string>;
  claimable_balances_amount: string;
  liquidity_pools_amount: string;
  contracts_amount: string;
}

function summarize(records: AssetStats[]): IssuanceSummary | null {
  let assetCount = 0;
  let holderCount = 0;
  for (const r of records) {
    const accounts = Object.values(r.accounts);
    const counts = [r.num_claimable_balances, r.num_liquidity_pools, r.num_contracts];
    if (!accounts.every(Number.isInteger) || !counts.every(Number.isInteger)) {
      throw new IssuerReadError();
    }
    const amounts = [
      ...Object.values(r.balances),
      r.claimable_balances_amount,
      r.liquidity_pools_amount,
      r.contracts_amount,
    ];
    if (!amounts.some((a) => BigInt(xlmToStroops(a)) > 0n)) continue;
    assetCount += 1;
    holderCount += accounts.reduce((n, c) => n + c, 0) + counts.reduce((n, c) => n + c, 0);
  }
  return assetCount > 0 ? { assetCount, holderCount } : null;
}

/**
 * Whether the closing account issued assets that are still held, and how many.
 *
 * A provider running with asset statistics disabled answers 200 with no records, which reads
 * as "issues nothing"; that case cannot be told apart from a real empty result. Any other
 * failure, including a 404, is an `IssuerReadError`. That is why this never fails over: an empty
 * answer opens the issuer gate, and moving to another provider after an outage would trade a
 * refusal for that. It reads the provider the account snapshot came from, or the primary, so a
 * snapshot that failed over carries this read with it: every provider in a list needs asset stats,
 * the same reliance a lone provider has always had.
 */
export async function assessIssuance(
  address: string,
  network: Network,
  deps: IssuanceDeps = defaultIssuanceDeps()
): Promise<IssuanceSummary | null> {
  try {
    const records = await horizonPaginate<AssetStats>(
      `/assets?asset_issuer=${address}&limit=${ISSUANCE_PAGE_LIMIT}`,
      deps.horizon(network),
      ISSUANCE_PAGE_LIMIT,
      ISSUANCE_MAX_ASSETS
    );
    return summarize(records);
  } catch (e) {
    throw e instanceof IssuerReadError ? e : new IssuerReadError();
  }
}

/** An issuance read that left before the account was there. */
export interface EarlyIssuance {
  /** Whether its answer will do for an account read at ledger `since`, `Infinity` when none will. */
  standsFor: (since: number) => Promise<boolean>;
  /** That answer when it will, and the one to another question when not, which has to come from
   *  `ledger` or a later one too. */
  answerFor: (since: number, ledger?: number) => Promise<IssuanceSummary | null>;
}

/**
 * Starts the issuance read beside the account's. It belongs to the provider the account snapshot
 * comes from, which is not known yet. Once the account has been read, its answer will not do when that
 * turned out to be another one, when the read failed, or when it does not say it comes from the
 * account's ledger or a later one: the account may have issued since. The next answer can come from
 * another node of the provider, one that is behind, so it is held to the account's ledger as well.
 */
export function startIssuanceRead(source: string, network: Network): EarlyIssuance {
  const provider = (): string =>
    pinnedHorizonSource(network)?.baseUrl ?? PATH_ROUTING_API_URLS[network];
  const { horizon } = defaultIssuanceDeps();
  const ask = async (): Promise<{ issued: IssuanceSummary | null; oldest: number }> => {
    let oldest = Infinity;
    const onLedger = (ledger: number): void => {
      oldest = Math.min(oldest, ledger);
    };
    const noted = { onLedger, onLedgerMissing: () => onLedger(0) };
    const issued = await assessIssuance(source, network, {
      horizon: (n) => ({ ...horizon(n), ...noted }),
    });
    return { issued, oldest };
  };
  const asked = provider();
  const early = ahead(ask());
  const standsFor = async (since: number): Promise<boolean> =>
    since !== Infinity &&
    provider() === asked &&
    early.then(
      ({ oldest }) => oldest >= since,
      () => false
    );
  const askUntilFrom = async (ledger: number): Promise<IssuanceSummary | null> => {
    const until = Date.now() + HORIZON_CATCH_UP_MS;
    for (;;) {
      const { issued, oldest } = await ask();
      if (oldest >= ledger) return issued;
      if (Date.now() >= until) throw new IssuerReadError();
      await pause(HORIZON_BEHIND_RETRY_MS, resolveDeadline().signal);
    }
  };
  return {
    standsFor,
    answerFor: (since, ledger = 0) =>
      ahead(
        standsFor(since).then(async (stands) =>
          stands ? (await early).issued : askUntilFrom(ledger)
        )
      ),
  };
}
