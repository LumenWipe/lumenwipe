/**
 * How a Stellar RPC picks events by topic, for the stubs that answer `getEvents`.
 */
import { rpc, xdr } from "@stellar/stellar-sdk";

/** One topic pattern, matched the way the RPC matches it: `*` stands for exactly one segment, so
 *  a pattern otherwise matches only a topic list of its own length, and `**` - legal only as the
 *  last segment - stands for zero or more remaining ones. Modelling this is the whole point of
 *  the stub: a filter built for the wrong number of segments must come back empty here, the way
 *  it does against a live network, instead of quietly matching anyway and hiding the bug. */
function patternMatches(pattern: string[], encoded: string[]): boolean {
  if (pattern[pattern.length - 1] === "**") {
    const head = pattern.slice(0, -1);
    return (
      encoded.length >= head.length &&
      head.every((segment, i) => segment === "*" || segment === encoded[i])
    );
  }
  return (
    pattern.length === encoded.length &&
    pattern.every((segment, i) => segment === "*" || segment === encoded[i])
  );
}

/** The RPC ORs across every pattern of every filter, so the stub collects them all rather than
 *  reading `filters[0]` - splitting the same patterns across two filter objects is an equivalent
 *  request and must behave identically here. */
export function topicsMatch(patterns: string[][], topic: xdr.ScVal[]): boolean {
  if (patterns.length === 0) return true;
  const encoded = topic.map((t) => t.toXDR("base64"));
  return patterns.some((pattern) => patternMatches(pattern, encoded));
}

export function requestedPatterns(filters: rpc.Api.EventFilter[] | undefined): string[][] {
  return (filters ?? []).flatMap((f) => f.topics ?? []);
}
