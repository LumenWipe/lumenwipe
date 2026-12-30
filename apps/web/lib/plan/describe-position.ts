import type { AccountState, DefiPosition } from "@/types/account";
import type { DefiProtocol } from "@lumenwipe/types";
import type { Locale } from "@/lib/i18n/locale";
import { PLAN } from "@/lib/i18n/messages/app/plan";

// Keyed by the full DefiProtocol union, not just DefiPosition["protocol"]: an allowance's
// spenderProtocol and an UnrecognizedDefiPosition's protocol are both typed DefiProtocol, so
// either can name a protocol (e.g. xbull) that never appears as an actual position type.
export const PROTOCOL_LABELS: Record<DefiProtocol, string> = {
  blend: "Blend",
  aquarius: "Aquarius",
  soroswap: "Soroswap",
  phoenix: "Phoenix",
  fxdao: "FxDAO",
  xbull: "xBull",
  xoxno: "XOXNO",
};

function shortAddr(addr: string): string {
  return `${addr.slice(0, 8)}…${addr.slice(-8)}`;
}

export function symbolFor(
  address: string,
  enrichment: AccountState["defiPositions"]["enrichment"]
): string {
  return enrichment[address]?.symbol ?? shortAddr(address);
}

/** A decimal string trimmed for reading: up to 7 decimals, at least 2, no trailing noise - but a
 *  nonzero amount is never rounded down to zero; a dust balance keeps every digit it has. */
export function formatPositionAmount(amount: string): string {
  const [whole = "0", frac = ""] = amount.split(".");
  let kept = frac.slice(0, 7).replace(/0+$/, "");
  if (kept === "" && /[1-9]/.test(frac)) kept = frac.replace(/0+$/, "");
  const grouped = /^\d+$/.test(whole) ? BigInt(whole).toLocaleString("en-US") : whole;
  return `${grouped}.${kept.padEnd(2, "0")}`;
}

/** What a position's line shows, as data: every value already as it is shown, so the line can be
 *  worded in any language later, as the receipt does when it is reopened. */
export type PositionLine = { protocol: string } & (
  | {
      form: "display";
      pool: string;
      kind: DefiPosition["positionType"] | "backstop";
      /** The underlying amount and its asset, or the asset alone. */
      held: { amount: string | null; asset: string | null; collateral: string | null } | null;
      apy: { pct: string; paid: boolean } | null;
      detail: string | null;
    }
  | { form: "supply"; symbol: string; backstop: boolean }
  | { form: "borrow"; symbol: string }
  | { form: "lp"; shares: string }
  | { form: "stake"; amount: string }
  | { form: "cdp"; denomination: string; collateral: string; debt: string }
);

/** The values a position's line shows. */
export function positionLine(
  position: DefiPosition,
  enrichment: AccountState["defiPositions"]["enrichment"]
): PositionLine {
  const protocol = PROTOCOL_LABELS[position.protocol];
  const display = position.display;
  if (display) {
    const amount = display.amount === null ? null : formatPositionAmount(display.amount);
    const collateral =
      display.amount !== null &&
      display.collateralAmount !== null &&
      display.collateralAmount !== "0"
        ? formatPositionAmount(display.collateralAmount)
        : null;
    return {
      protocol,
      form: "display",
      pool: display.pool ?? shortAddr(position.contractAddress),
      kind:
        position.positionType === "supply" && position.isBackstop
          ? "backstop"
          : position.positionType,
      held:
        amount === null && !display.asset
          ? null
          : { amount, asset: display.asset ?? null, collateral },
      apy:
        display.yieldPct === null
          ? null
          : { pct: display.yieldPct, paid: display.yieldKind === "paid" },
      detail: display.detail ?? null,
    };
  }
  switch (position.positionType) {
    case "supply":
      return {
        protocol,
        form: "supply",
        symbol: symbolFor(position.assetAddress, enrichment),
        backstop: position.isBackstop === true,
      };
    case "borrow":
      return { protocol, form: "borrow", symbol: symbolFor(position.assetAddress, enrichment) };
    case "lp":
      // A concentrated pool has no shares: the pool alone, and no number that looks like some.
      if (position.protocol === "aquarius" && position.poolType === "concentrated") {
        const pool = shortAddr(position.contractAddress);
        return { protocol, form: "display", pool, kind: "lp", held: null, apy: null, detail: null };
      }
      return { protocol, form: "lp", shares: position.shareAmount };
    case "stake":
      return { protocol, form: "stake", amount: position.stakedAmount };
    case "cdp":
      return {
        protocol,
        form: "cdp",
        denomination: position.denomination,
        collateral: position.collateralAmount,
        debt: position.debtAmount,
      };
  }
}

/** A position's line, worded for `locale`. */
export function describePositionLine(line: PositionLine, locale: Locale): string {
  const T = PLAN[locale].positions;
  switch (line.form) {
    case "display": {
      const kind = line.kind === "backstop" ? T.backstop : T.kinds[line.kind];
      const parts = [line.protocol, line.pool, kind];
      if (line.held && line.held.amount !== null) {
        let held = line.held.amount;
        if (line.held.asset) held += ` ${line.held.asset}`;
        if (line.held.collateral !== null) held += T.asCollateral(line.held.collateral);
        parts.push(held);
      } else if (line.held?.asset) {
        parts.push(line.held.asset);
      }
      if (line.apy !== null) parts.push(T.apy(line.apy.pct, line.apy.paid));
      if (line.detail) parts.push(line.detail);
      return parts.join(" · ");
    }
    case "supply":
      return T.supply(line.protocol, line.symbol, line.backstop);
    case "borrow":
      return T.borrow(line.protocol, line.symbol);
    case "lp":
      return T.lp(line.protocol, line.shares);
    case "stake":
      return T.stake(line.protocol, line.amount);
    case "cdp":
      return T.cdp(line.protocol, line.denomination, line.collateral, line.debt);
  }
}

/**
 * One line per detected position, shared by the plan preview and the completion receipt so both
 * name a position the same way.
 *
 * With display data from the analysis (pool name, symbol, underlying amount, yield) it reads the
 * way the protocol's own UI would: "Blend · Comet pool · Supply · 10.00 XLM (2.00 as collateral) ·
 * 3.99% APY". Without it, it describes what's held rather than a computed balance - Blend's
 * bToken/dToken amounts are interest-bearing share counts, not the underlying asset amount, so
 * the fallback reports what the provider returned rather than implying a conversion.
 */
export function describeDefiPosition(
  position: DefiPosition,
  enrichment: AccountState["defiPositions"]["enrichment"],
  locale: Locale
): string {
  return describePositionLine(positionLine(position, enrichment), locale);
}

/** The contracts (pools, pairs, vaults) the positions live in, in first-seen order. */
export function positionContracts(positions: DefiPosition[]): string[] {
  return [...new Set(positions.map((p) => p.contractAddress))];
}
