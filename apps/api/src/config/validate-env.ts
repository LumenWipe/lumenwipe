/**
 * Startup configuration check.
 *
 * The service used to boot happily without the config it needs and fail later, per request, in
 * whatever way each missing value happened to break. That is the expensive kind of failure: a
 * green deploy, a healthy-looking instance, and users meeting the problem one at a time. This
 * turns it into a refusal to start, with the variable named.
 *
 * The line it draws is between config that is *required to do the job at all* and config that
 * only enables an optional path. A missing API key means every authenticated route rejects
 * everything - the service is up and useless, which is worse than down. A missing mainnet
 * mediator secret means exchange closes on mainnet are unavailable, which is a real and
 * currently intended state; refusing to boot over it would take testnet down with it.
 */

import { endpointHeaderVars, splitEndpointList, type Network } from "./networks";
import { isMalformedFlag, ON_UNLESS_FALSE_FLAGS, flagOn } from "./kill-switches";
import { firestoreDatabaseId, isFirestoreDatabaseId } from "./firestore";

export interface EnvProblem {
  variable: string;
  message: string;
}

/** Values without which the service cannot serve its purpose. */
const REQUIRED: Array<{ name: string; why: string }> = [
  {
    name: "API_KEYS",
    why:
      "every authenticated route rejects every request without it, so the service would be " +
      "running and unusable",
  },
];

/**
 * Values whose absence disables a path rather than the service. Reported at startup so the
 * operator learns it here, not from a user hitting the disabled path.
 */
const OPTIONAL: Array<{ name: string; consequence: string }> = [
  {
    name: "MEDIATOR_SECRET_MAINNET",
    consequence: "mainnet exchange closes are unavailable (testnet is unaffected)",
  },
  {
    name: "MEDIATOR_SECRET_TESTNET",
    consequence: "testnet exchange closes are unavailable",
  },
  {
    name: "FEE_ACCOUNT_SECRET_MAINNET",
    consequence: "mainnet sponsored-fee closes are unavailable (testnet is unaffected)",
  },
  {
    name: "FEE_ACCOUNT_SECRET_TESTNET",
    consequence: "testnet sponsored-fee closes are unavailable",
  },
  {
    name: "SOROSWAP_API_KEY",
    consequence:
      "Soroban token conversion to XLM is unavailable: held tokens can be sent or left, not swapped",
  },
  {
    name: "STELLARINDEX_API_KEY",
    consequence:
      "Soroban token and allowance discovery do not read StellarIndex, so a token outside the " +
      "bundled lists and detected positions is found only in recent events or by contract " +
      "address, and a mainnet account cannot be analyzed while no Horizon provider answers",
  },
  {
    name: "OCTOPOS_API_KEY",
    consequence:
      "DeFi position detection runs at OctoPos's free/IP rate-limit tier instead of the " +
      "authenticated tier, and an analysis or a plan goes on without OctoPos once it has read " +
      "the ledger",
  },
  {
    name: "ADMIN_API_TOKEN",
    consequence: "self-serve API key management (create/list/revoke/rotate) is unavailable",
  },
  {
    name: "INTEGRATOR_AUTH_SECRET",
    consequence: "wallet sign-in for self-service API key management is unavailable",
  },
  {
    name: "FIRESTORE_PROJECT_ID",
    consequence:
      "self-serve API keys and the public close counter are not durable (in-memory fallbacks " +
      "are used) and admin key management is unavailable",
  },
];

const ENDPOINT_LISTS: ReadonlyArray<{
  base: "STELLAR_RPC" | "PATH_ROUTING_API";
  network: Network;
  ifUnset: string;
}> = [
  {
    base: "STELLAR_RPC",
    network: "mainnet",
    ifUnset: "mainnet reads and submissions would use the compiled-in public endpoint",
  },
  { base: "STELLAR_RPC", network: "testnet", ifUnset: "" },
  {
    base: "PATH_ROUTING_API",
    network: "mainnet",
    ifUnset: "mainnet account reads would be unavailable",
  },
  { base: "PATH_ROUTING_API", network: "testnet", ifUnset: "" },
];

/** The new name wins whenever present, even empty, exactly as `readEnv` in networks.ts decides. */
function effectiveEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return name in env ? env[name] : env[`NEXT_PUBLIC_${name}`];
}

function sameEndpointKey(url: URL): string {
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}${url.search}`;
}

/** Messages name positions, never values: a provider URL can carry a key. */
function endpointListProblems(
  variable: string,
  urls: string[],
  env: NodeJS.ProcessEnv,
  list: (typeof ENDPOINT_LISTS)[number]
): EnvProblem[] {
  const problems: EnvProblem[] = [];
  const seen = new Set<string>();
  urls.forEach((raw, i) => {
    const position = i + 1;
    const report = (issue: string): void => {
      problems.push({ variable, message: `${variable} entry ${position} ${issue}.` });
    };
    let url: URL | undefined;
    try {
      url = new URL(raw);
    } catch {
      report("is not a valid URL");
    }
    if (url) {
      if (url.protocol !== "https:") report("must use https");
      const key = sameEndpointKey(url);
      if (seen.has(key)) report("duplicates an earlier entry");
      seen.add(key);
    }
    const vars = endpointHeaderVars(list.base, list.network, position);
    const hasName = Boolean(effectiveEnv(env, vars.name));
    const hasValue = Boolean(effectiveEnv(env, vars.value));
    if (hasName !== hasValue) report(`needs both ${vars.name} and ${vars.value}, or neither`);
  });
  return problems;
}

/**
 * Checks the environment. Returns the fatal problems; `warnings` are for logging.
 *
 * Pure and returning rather than throwing, so the boot sequence decides what to do and so this
 * is testable without spawning a process.
 */
export function checkEnv(env: NodeJS.ProcessEnv = process.env): {
  problems: EnvProblem[];
  warnings: EnvProblem[];
} {
  const problems: EnvProblem[] = [];
  const warnings: EnvProblem[] = [];

  for (const { name, why } of REQUIRED) {
    // Whitespace-only counts as missing: `API_KEYS=""` in a deploy config is a mistake, not a
    // deliberate choice to reject all traffic.
    if (!env[name] || env[name]!.trim() === "") {
      problems.push({ variable: name, message: `${name} is not set - ${why}.` });
    }
  }

  const apiKeys = env.API_KEYS?.trim();
  if (apiKeys && countUsableKeys(apiKeys) === 0) {
    // Counted with the same rule the service parses by, not a substring check for "=". A
    // check that only looked for the character passed `=abc` (empty label) and `label=`
    // (empty key), both of which yield zero usable keys - so the process booted green and
    // every authenticated route 401'd, which is exactly the state this exists to prevent.
    problems.push({
      variable: "API_KEYS",
      message:
        "API_KEYS yields no usable key. It must be comma-separated `label=key` pairs with " +
        "both halves non-empty; the client's 401 gives no hint that the server side is " +
        "malformed.",
    });
  }

  for (const { name, consequence } of OPTIONAL) {
    if (!env[name] || env[name]!.trim() === "") {
      warnings.push({ variable: name, message: `${name} is not set - ${consequence}.` });
    }
  }

  // A kill switch that does not parse is refused rather than read as on: the new revision fails
  // to start and the previous one keeps serving, so the operator sees the switch did not take.
  for (const { name, pauses } of ON_UNLESS_FALSE_FLAGS) {
    if (isMalformedFlag(env[name])) {
      problems.push({ variable: name, message: `${name} must be true or false.` });
    } else if (!flagOn(env[name])) {
      warnings.push({ variable: name, message: `${name} is false - ${pauses}.` });
    }
  }

  // A wrong database id would boot and then fail every key lookup; refusing it keeps the previous
  // revision serving.
  if (!isFirestoreDatabaseId(firestoreDatabaseId(env))) {
    problems.push({
      variable: "FIRESTORE_DATABASE_ID",
      message:
        "FIRESTORE_DATABASE_ID must be `(default)` or 4 to 63 lowercase letters, digits or " +
        "hyphens, starting with a letter and not ending with a hyphen.",
    });
  }

  for (const list of ENDPOINT_LISTS) {
    const variable = `${list.base}_${list.network.toUpperCase()}`;
    const urls = splitEndpointList(effectiveEnv(env, variable)?.trim());
    // A list only becomes fatal once it is one: a lone URL boots exactly as it always has.
    if (urls.length > 1) problems.push(...endpointListProblems(variable, urls, env, list));
    if (list.network !== "mainnet" || urls.length > 0 || env.NODE_ENV !== "production") continue;
    problems.push({
      variable,
      message: `${variable} is not set - ${list.ifUnset}. A production boot requires an explicit mainnet endpoint.`,
    });
  }

  return { problems, warnings };
}

/**
 * How many usable keys a raw API_KEYS value yields.
 *
 * Mirrors `ApiKeyService`'s parse deliberately: `indexOf("=")` so a key containing `=` (base64
 * padding) keeps its padding, `eq <= 0` so an empty label is rejected, and both halves
 * required after trimming.
 */
function countUsableKeys(raw: string): number {
  return raw.split(",").filter((pair) => {
    const eq = pair.indexOf("=");
    if (eq <= 0) return false;
    return pair.slice(0, eq).trim().length > 0 && pair.slice(eq + 1).trim().length > 0;
  }).length;
}

/** Formats the fatal problems into the message the process exits with. */
export function formatEnvFailure(problems: EnvProblem[]): string {
  return [
    "Refusing to start: required configuration is missing or malformed.",
    ...problems.map((p) => `  - ${p.message}`),
    "See apps/api/.env.example for the expected shape.",
  ].join("\n");
}
