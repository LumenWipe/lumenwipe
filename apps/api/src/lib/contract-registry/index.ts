import rawRegistry from "@/config/contract-registry.json";
import type { DefiProtocol, Network } from "@lumenwipe/types";
import { StrKey } from "@stellar/stellar-sdk";
import type { CodeIdentity } from "@/lib/stellar/contract-instance";

/**
 * The versioned wasmHash contract registry architecture.md §9 describes, shared by two consumers:
 *
 * - The testnet DeFi-detection fallback (#148) asks "which contracts do I probe for a position on
 *   this network?" - `entriesForNetwork` / `entriesForProtocol` - and then confirms each one is
 *   still running the code it was verified against.
 * - Every exit adapter asks "which interface does this contract speak?" - `resolveCode` - before
 *   it builds anything. An unknown hash resolves to `{ status: "unknown" }`, and the
 *   caller's only safe move is to flag the position for manual review and build nothing (§9.9).
 *
 * Resolution is network-scoped: an entry records the network its hash was verified on, and a hash
 * resolved from any other network is unknown there. Content-addressing makes the interface the
 * same everywhere, but "someone verified this version on this network" is what the registry
 * actually records, so the lookup enforces it rather than leaving it as reviewer folklore.
 *
 * The data lives in src/config/contract-registry.json and is community-updated by pull request
 * (§14), which is why loading validates every field instead of trusting the file: a typo'd hash,
 * protocol name, or checksum-invalid address in a merged PR must fail the build's tests, never
 * resolve wrongly at runtime. A protocol upgrade is a new entry here plus an adapter change, not
 * a rewrite (§18).
 *
 * Not served over HTTP, unlike the exchange registry: the web holds no transaction-building or
 * position-detection logic (CLAUDE.md's trust boundary), so nothing client-side ever needs a
 * wasmHash. This stays an internal API module.
 */

// Record<...> tables rather than bare arrays so the type system enforces exhaustiveness in both
// directions: a member added to the shared union without a row here fails to compile, and so
// does a typo'd key.
const PROTOCOLS: Record<DefiProtocol, true> = {
  blend: true,
  aquarius: true,
  soroswap: true,
  phoenix: true,
  fxdao: true,
  xbull: true,
  xoxno: true,
};
const NETWORKS: Record<Network, true> = { mainnet: true, testnet: true };

export type ContractKind =
  | "pool"
  | "pair"
  | "backstop"
  | "stake"
  | "vault"
  | "factory"
  | "router"
  | "aggregator"
  | "adapter"
  | "executable-owner";
const KINDS: Record<ContractKind, true> = {
  pool: true,
  pair: true,
  backstop: true,
  stake: true,
  vault: true,
  factory: true,
  router: true,
  aggregator: true,
  adapter: true,
  "executable-owner": true,
};

const ALL_PROTOCOLS = Object.keys(PROTOCOLS) as DefiProtocol[];
const ALL_NETWORKS = Object.keys(NETWORKS) as Network[];
const ALL_KINDS = Object.keys(KINDS) as ContractKind[];

export interface ContractRegistryEntry {
  network: Network;
  protocol: DefiProtocol;
  kind: ContractKind;
  /** Contract address (C...) of the deployed instance. */
  address: string;
  /** 64 lowercase hex chars - the SHA-256 of the deployed code. Null only for an entry documented
   *  by the protocol's own docs but not currently resolvable on-chain (`verifiedLive: false`) -
   *  never fabricated to fill the field. */
  wasmHash: string | null;
  /** Set, with `executableTag`, when the instance runs a CAP-85 external reference: the contract
   *  whose tag entry names the code. The owner can repoint the tag, so it is pinned as part of the
   *  code's identity; absent means the instance must carry its Wasm hash itself. */
  executableOwner?: string;
  executableTag?: string;
  /** The code of an upgrade the contract has announced on the ledger and not applied yet, accepted
   *  next to `wasmHash` so nothing halts the moment it is applied. Set only after the same review a
   *  re-pin gets, and only for Wasm the instance carries itself. A re-pin to it removes it. */
  announcedWasmHash?: string;
  /** How the announced code was reviewed. Always set with `announcedWasmHash`. */
  announcedVerifiedBy?: string;
  /** Set, with `announcedExecutableTag`, when the protocol has announced that its contracts will
   *  take their code from another contract. They move to it one by one, so the code this entry
   *  pins is accepted both ways: carried by the instance, or named by this owner's tag. The owner
   *  is an `executable-owner` entry, so every read verifies its code. */
  announcedExecutableOwner?: string;
  announcedExecutableTag?: string;
  /** The protocol's own version name for this code, e.g. "v2". */
  version: string;
  label: string;
  /** Whether the address resolved on-chain when the entry was last verified. */
  verifiedLive: boolean;
  /** The exact command or explorer link the hash was verified with, so a reviewer can re-run it.
   *  Required on mainnet. */
  verifiedBy?: string;
  /** Where the address and its code are published, or what names them: the protocol's docs or
   *  contracts file, an explorer directory, the contract that points at this one. Required on
   *  mainnet. */
  source?: string;
  /** The last day this entry's live code was checked against `wasmHash`. Never earlier than the
   *  file's `lastVerified`, since a full re-verification checks every entry. Required on mainnet. */
  verifiedAt?: string;
  /** Set on a testnet contract LumenWipe deployed itself, never a protocol's own deployment. */
  ownDeployment?: true;
}

export interface ContractRegistry {
  version: string;
  /**
   * Per protocol, the code versions that are registered only so they are recognized and refused:
   * code that exposes no exit entry point. An entry running one of them is never a contract an
   * exit or a conversion may touch, here or in the web's bundled copy, even while it is verified
   * live; the protocol's adapter refuses it by name.
   */
  noExitVersions: Partial<Record<DefiProtocol, string[]>>;
  /** The date a human last checked every entry against live RPC and the protocols' own docs. */
  lastVerified: string;
  /** After this date the data is treated as unusable, not merely old. */
  validUntil: string;
  source: string;
  entries: ContractRegistryEntry[];
}

/**
 * The result an exit adapter must branch on. Modeled as a union rather than `entry | null` so
 * that "unknown" is a value that has to be handled, not an absence that can be optional-chained
 * past on the way to building a wrong exit. Several deployed instances can share one code hash
 * (every pool a factory deploys does), so a known result names the code version, not one address.
 */
export type ContractResolution =
  | {
      status: "known";
      protocol: DefiProtocol;
      kind: ContractKind;
      version: string;
      wasmHash: string;
    }
  | { status: "unknown"; wasmHash: string };

const WASM_HASH_SHAPE = /^[0-9a-f]{64}$/;
const ISO_DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
/** Community-edited fields stay human-sized; a URL, a CLI command, or a label fits, a blob does not. */
const MAX_FIELD_LENGTH = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function fail(path: string, problem: string): never {
  throw new Error(`contract-registry.json: ${path} ${problem}`);
}

function requireKeys(value: Record<string, unknown>, path: string, allowed: string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`${path}.${key}`, "is not a recognized field");
  }
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    fail(path, "must be a non-empty string");
  }
  if (value.length > MAX_FIELD_LENGTH) {
    fail(path, `must be at most ${MAX_FIELD_LENGTH} characters`);
  }
  return value;
}

function requireDate(value: unknown, path: string): string {
  const date = requireString(value, path);
  if (!ISO_DATE_SHAPE.test(date) || !Number.isFinite(Date.parse(`${date}T00:00:00Z`))) {
    fail(path, "must be a YYYY-MM-DD date");
  }
  return date;
}

function validateEntry(raw: unknown, path: string): ContractRegistryEntry {
  if (!isRecord(raw)) fail(path, "must be an object");
  requireKeys(raw, path, [
    "network",
    "protocol",
    "kind",
    "address",
    "wasmHash",
    "version",
    "label",
    "verifiedLive",
    "verifiedBy",
    "source",
    "verifiedAt",
    "ownDeployment",
    "executableOwner",
    "executableTag",
    "announcedWasmHash",
    "announcedVerifiedBy",
    "announcedExecutableOwner",
    "announcedExecutableTag",
  ]);
  if (!isOneOf(raw.network, ALL_NETWORKS)) {
    fail(`${path}.network`, `must be one of: ${ALL_NETWORKS.join(", ")}`);
  }
  if (!isOneOf(raw.protocol, ALL_PROTOCOLS)) {
    fail(`${path}.protocol`, `must be one of: ${ALL_PROTOCOLS.join(", ")}`);
  }
  if (!isOneOf(raw.kind, ALL_KINDS)) {
    fail(`${path}.kind`, `must be one of: ${ALL_KINDS.join(", ")}`);
  }
  const address = requireString(raw.address, `${path}.address`);
  // Full StrKey decode, not a shape regex: the trailing CRC16 checksum exists precisely so a
  // single transposed character is caught here at merge time, not at probe time on live testnet.
  if (!StrKey.isValidContract(address)) {
    fail(`${path}.address`, "must be a valid C... contract address (StrKey checksum)");
  }
  if (typeof raw.verifiedLive !== "boolean") fail(`${path}.verifiedLive`, "must be a boolean");

  let wasmHash: string | null;
  if (raw.wasmHash === null) {
    // A null hash is the honest record of "documented but not resolvable right now". An entry
    // that did resolve live has a hash by definition, so null there is a missing field, not a fact.
    if (raw.verifiedLive) fail(`${path}.wasmHash`, "cannot be null when verifiedLive is true");
    wasmHash = null;
  } else {
    wasmHash = requireString(raw.wasmHash, `${path}.wasmHash`);
    if (!WASM_HASH_SHAPE.test(wasmHash)) {
      fail(`${path}.wasmHash`, "must be 64 lowercase hex characters, or null");
    }
  }

  const entry: ContractRegistryEntry = {
    network: raw.network,
    protocol: raw.protocol,
    kind: raw.kind,
    address,
    wasmHash,
    version: requireString(raw.version, `${path}.version`),
    label: requireString(raw.label, `${path}.label`),
    verifiedLive: raw.verifiedLive,
  };
  // A mainnet entry names a contract a user may be asked to authorize, so how, where and when
  // its hash was checked is part of the entry, not an optional note.
  const mainnet = raw.network === "mainnet";
  if (raw.verifiedBy !== undefined || mainnet) {
    entry.verifiedBy = requireString(raw.verifiedBy, `${path}.verifiedBy`);
  }
  if (raw.source !== undefined || mainnet) {
    entry.source = requireString(raw.source, `${path}.source`);
  }
  if (raw.verifiedAt !== undefined || mainnet) {
    entry.verifiedAt = requireDate(raw.verifiedAt, `${path}.verifiedAt`);
  }
  if (raw.ownDeployment !== undefined) {
    if (raw.ownDeployment !== true) fail(`${path}.ownDeployment`, "must be true when present");
    if (mainnet) fail(`${path}.ownDeployment`, "is allowed only on testnet");
    if (entry.verifiedBy === undefined) {
      fail(`${path}.verifiedBy`, "is required on an entry LumenWipe deployed itself");
    }
    entry.ownDeployment = true;
  }
  if (raw.executableOwner !== undefined || raw.executableTag !== undefined) {
    if (raw.executableOwner === undefined || raw.executableTag === undefined) {
      fail(path, "must set executableOwner and executableTag together");
    }
    if (wasmHash === null) fail(`${path}.executableOwner`, "needs the wasmHash its tag names");
    const owner = requireString(raw.executableOwner, `${path}.executableOwner`);
    if (!StrKey.isValidContract(owner)) {
      fail(`${path}.executableOwner`, "must be a valid C... contract address (StrKey checksum)");
    }
    entry.executableOwner = owner;
    entry.executableTag = requireString(raw.executableTag, `${path}.executableTag`);
  }
  if (raw.announcedWasmHash !== undefined || raw.announcedVerifiedBy !== undefined) {
    const announced = requireString(raw.announcedWasmHash, `${path}.announcedWasmHash`);
    if (!WASM_HASH_SHAPE.test(announced)) {
      fail(`${path}.announcedWasmHash`, "must be 64 lowercase hex characters");
    }
    if (wasmHash === null || !raw.verifiedLive) {
      fail(`${path}.announcedWasmHash`, "needs an entry verified live with its own wasmHash");
    }
    if (announced === wasmHash) fail(`${path}.announcedWasmHash`, "must differ from wasmHash");
    if (entry.executableOwner !== undefined) {
      fail(`${path}.announcedWasmHash`, "is not allowed with executableOwner");
    }
    entry.announcedWasmHash = announced;
    entry.announcedVerifiedBy = requireString(
      raw.announcedVerifiedBy,
      `${path}.announcedVerifiedBy`
    );
  }
  if (raw.announcedExecutableOwner !== undefined || raw.announcedExecutableTag !== undefined) {
    if (raw.announcedExecutableOwner === undefined || raw.announcedExecutableTag === undefined) {
      fail(path, "must set announcedExecutableOwner and announcedExecutableTag together");
    }
    if (!raw.verifiedLive) {
      fail(`${path}.announcedExecutableOwner`, "needs an entry verified live");
    }
    if (entry.executableOwner !== undefined) {
      fail(`${path}.announcedExecutableOwner`, "is not allowed with executableOwner");
    }
    entry.announcedExecutableOwner = requireString(
      raw.announcedExecutableOwner,
      `${path}.announcedExecutableOwner`
    );
    entry.announcedExecutableTag = requireString(
      raw.announcedExecutableTag,
      `${path}.announcedExecutableTag`
    );
  }
  return entry;
}

/** Absent means none. A listed version must be one an entry of that protocol actually runs, so
 *  a typo cannot leave the real version silently exit-capable. */
function validateNoExitVersions(
  raw: unknown,
  entries: ContractRegistryEntry[]
): Partial<Record<DefiProtocol, string[]>> {
  if (raw === undefined) return {};
  if (!isRecord(raw)) fail("noExitVersions", "must be an object");
  const out: Partial<Record<DefiProtocol, string[]>> = {};
  for (const [protocol, versions] of Object.entries(raw)) {
    const path = `noExitVersions.${protocol}`;
    if (!isOneOf(protocol, ALL_PROTOCOLS)) fail(path, "is not a recognized protocol");
    if (!Array.isArray(versions)) fail(path, "must be an array of versions");
    out[protocol] = versions.map((version, i) => {
      const name = requireString(version, `${path}[${i}]`);
      if (!entries.some((e) => e.protocol === protocol && e.version === name)) {
        fail(`${path}[${i}]`, `names a version no ${protocol} entry runs`);
      }
      return name;
    });
  }
  return out;
}

function deepFreeze(registry: ContractRegistry): ContractRegistry {
  for (const versions of Object.values(registry.noExitVersions)) Object.freeze(versions);
  Object.freeze(registry.noExitVersions);
  for (const entry of registry.entries) Object.freeze(entry);
  Object.freeze(registry.entries);
  return Object.freeze(registry);
}

/**
 * Pure validator, exported so the unit suite can both reject malformed shapes and - the part
 * that matters for community PRs - assert that the shipped JSON itself always parses. A registry
 * edit that breaks this fails CI before it can ship. The validated structure comes back deeply
 * frozen: lookups hand out these exact objects, and a consumer mutating one must throw rather
 * than silently rewrite what every later resolution in the process returns.
 */
export function validateContractRegistry(raw: unknown): ContractRegistry {
  if (!isRecord(raw)) fail("root", "must be an object");
  requireKeys(raw, "root", [
    "version",
    "lastVerified",
    "validUntil",
    "source",
    "noExitVersions",
    "entries",
  ]);
  if (!Array.isArray(raw.entries)) fail("entries", "must be an array");

  const lastVerified = requireDate(raw.lastVerified, "lastVerified");
  const validUntil = requireDate(raw.validUntil, "validUntil");
  if (validUntil < lastVerified) fail("validUntil", "must not precede lastVerified");

  const entries = raw.entries.map((e, i) => validateEntry(e, `entries[${i}]`));
  entries.forEach((entry, i) => {
    if (entry.verifiedAt !== undefined && entry.verifiedAt < lastVerified) {
      fail(`entries[${i}].verifiedAt`, "must not precede lastVerified");
    }
  });

  const seenAddresses = new Set<string>();
  const versionByHash = new Map<string, ContractRegistryEntry>();
  const referenceByHash = new Map<string, string>();
  for (const entry of entries) {
    const addressKey = `${entry.network}:${entry.address}`;
    if (seenAddresses.has(addressKey)) fail("entries", `duplicate address ${addressKey}`);
    seenAddresses.add(addressKey);

    // One hash is one protocol version. Many instances may share it (every pool a factory
    // deploys does), so duplicates are fine - contradictions are not. A genuine collision (a fork
    // shipping byte-identical code) is ambiguous by nature and needs a human decision, not a merge.
    for (const hash of [entry.wasmHash, entry.announcedWasmHash]) {
      if (hash === null || hash === undefined) continue;
      const prior = versionByHash.get(hash);
      if (
        prior &&
        (prior.protocol !== entry.protocol ||
          prior.version !== entry.version ||
          prior.kind !== entry.kind)
      ) {
        fail("entries", `wasmHash ${hash} maps to conflicting protocol versions`);
      }
      versionByHash.set(hash, entry);

      // Resolution matches on the hash and the reference together, so on one network a hash is
      // either always carried by the instance or always named by one owner's tag. Both only while
      // its contracts move from one to the other, and then every entry that pins it says so.
      const hashKey = `${entry.network}:${hash}`;
      const reference = [
        entry.executableOwner,
        entry.executableTag,
        entry.announcedExecutableOwner,
        entry.announcedExecutableTag,
      ].join("/");
      const priorReference = referenceByHash.get(hashKey);
      if (priorReference !== undefined && priorReference !== reference) {
        fail("entries", `wasmHash ${hash} maps to conflicting executable references`);
      }
      referenceByHash.set(hashKey, reference);
    }

    // Whoever holds the tag decides the code, so its own code has to be one every read verifies.
    const owner = entry.announcedExecutableOwner;
    const isListed = entries.some(
      (e) =>
        e.kind === "executable-owner" &&
        e.verifiedLive &&
        e.address === owner &&
        e.network === entry.network &&
        e.protocol === entry.protocol
    );
    if (owner !== undefined && !isListed) {
      fail("entries", `announcedExecutableOwner ${owner} is not an executable-owner verified live`);
    }
  }

  return deepFreeze({
    version: requireString(raw.version, "version"),
    lastVerified,
    validUntil,
    source: requireString(raw.source, "source"),
    noExitVersions: validateNoExitVersions(raw.noExitVersions, entries),
    entries,
  });
}

/** An entry last verified more than this many days ago is flagged for re-verification. */
export const ENTRY_STALE_DAYS = 60;

/**
 * The entries whose `verifiedAt` is more than `maxAgeDays` days before `now`'s UTC day. Advisory:
 * the usability gate is `validUntil`, and this only says which entries a re-verification should
 * reach first. An entry without a date (testnet only) is not listed.
 */
export function staleEntries(
  registry: ContractRegistry,
  now: Date = new Date(),
  maxAgeDays: number = ENTRY_STALE_DAYS
): ContractRegistryEntry[] {
  const today = Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00Z`);
  return registry.entries.filter(
    (e) =>
      e.verifiedAt !== undefined &&
      (today - Date.parse(`${e.verifiedAt}T00:00:00Z`)) / 86_400_000 > maxAgeDays
  );
}

/** One GitHub Actions `::warning::` line per stale entry. */
export function staleEntryWarnings(
  registry: ContractRegistry,
  now: Date = new Date(),
  maxAgeDays: number = ENTRY_STALE_DAYS
): string[] {
  return staleEntries(registry, now, maxAgeDays).map(
    (e) =>
      `::warning title=Contract registry entry not re-verified in ${maxAgeDays} days::` +
      `${e.network} ${e.protocol} ${e.kind} ${e.address} was last verified ${e.verifiedAt}`
  );
}

/**
 * Whether live code is the code an entry pins: the same hash, reached the same way. An entry with a
 * reviewed `announcedWasmHash` pins that code too. Wasm carried by the instance matches only an
 * entry that takes its code from no owner; an external reference matches only the exact owner and
 * tag the entry pins or has announced, so a reference never falls back to a hash-only match.
 */
export function codeMatchesEntry(entry: ContractRegistryEntry, code: CodeIdentity): boolean {
  if (entry.wasmHash === null) return false;
  const announced =
    entry.announcedWasmHash !== undefined && code.wasmHash === entry.announcedWasmHash;
  if (code.wasmHash !== entry.wasmHash && !announced) return false;
  if (code.kind === "wasm") return entry.executableOwner === undefined;
  return (
    code.owner === (entry.executableOwner ?? entry.announcedExecutableOwner) &&
    code.tag === (entry.executableTag ?? entry.announcedExecutableTag)
  );
}

export interface ContractRegistryLookup {
  registry: ContractRegistry;
  isRegistryFresh: (now?: Date) => boolean;
  entriesForNetwork: (network: Network) => ContractRegistryEntry[];
  entriesForProtocol: (network: Network, protocol: DefiProtocol) => ContractRegistryEntry[];
  resolveCode: (network: Network, code: CodeIdentity) => ContractResolution;
  /** Whether an exit or a conversion may invoke this entry's contract: verified live, pinned to a
   *  hash, not running a version listed in `noExitVersions`, and not an `executable-owner`, which
   *  is registered only so the code it names is verified. */
  isExitCapable: (entry: ContractRegistryEntry) => boolean;
}

/**
 * Builds the lookup functions over one validated registry. The module-level exports are this
 * factory applied to the shipped JSON; tests apply it to fixtures, so every path - including a
 * known resolution - is exercised regardless of what the shipped file happens to contain.
 */
export function createContractRegistryLookup(registry: ContractRegistry): ContractRegistryLookup {
  const { entries } = registry;

  return {
    registry,

    /** Same fail-closed convention as lib/exchange-registry: compared as dates, not "days since,"
     *  so the rule lives in the data rather than in whichever consumer evaluates it. */
    isRegistryFresh(now: Date = new Date()): boolean {
      const validUntil = Date.parse(`${registry.validUntil}T23:59:59Z`);
      return Number.isFinite(validUntil) && now.getTime() <= validUntil;
    },

    entriesForNetwork(network: Network): ContractRegistryEntry[] {
      return entries.filter((e) => e.network === network);
    },

    entriesForProtocol(network: Network, protocol: DefiProtocol): ContractRegistryEntry[] {
      return entries.filter((e) => e.network === network && e.protocol === protocol);
    },

    isExitCapable(entry: ContractRegistryEntry): boolean {
      return (
        entry.kind !== "executable-owner" &&
        entry.verifiedLive &&
        entry.wasmHash !== null &&
        !(registry.noExitVersions[entry.protocol] ?? []).includes(entry.version)
      );
    },

    /**
     * Resolves a contract's live code to the protocol version it was verified as, on one network.
     * The hash comes from a live ledger read, so it is normalized (trimmed, lowercased) rather than
     * trusted to match the file's canonical form, and a malformed one resolves to "unknown" instead
     * of throwing: an odd contract on someone's account must surface as a manual-review flag, not
     * crash their close plan. A match needs the same hash and the same reference: Wasm carried by
     * the instance matches only an entry that takes its code from no owner, and an external
     * reference only the entry that names that exact owner and tag. A hash never verified on the
     * network is unknown.
     */
    resolveCode(network: Network, code: CodeIdentity): ContractResolution {
      if (typeof code?.wasmHash !== "string") return { status: "unknown", wasmHash: "" };
      const normalized = code.wasmHash.trim().toLowerCase();
      const match = entries.find(
        (e) => e.network === network && codeMatchesEntry(e, { ...code, wasmHash: normalized })
      );
      if (!match || match.wasmHash === null) return { status: "unknown", wasmHash: normalized };
      return {
        status: "known",
        protocol: match.protocol,
        kind: match.kind,
        version: match.version,
        wasmHash: normalized,
      };
    },
  };
}

const shipped = createContractRegistryLookup(validateContractRegistry(rawRegistry));

/** The registry as loaded and validated, with the freshness a consumer can judge it by. */
export function servedContractRegistry(): ContractRegistry {
  return shipped.registry;
}

export function isRegistryFresh(now: Date = new Date()): boolean {
  return shipped.isRegistryFresh(now);
}

export function entriesForNetwork(network: Network): ContractRegistryEntry[] {
  return shipped.entriesForNetwork(network);
}

export function entriesForProtocol(
  network: Network,
  protocol: DefiProtocol
): ContractRegistryEntry[] {
  return shipped.entriesForProtocol(network, protocol);
}

export function resolveCode(network: Network, code: CodeIdentity): ContractResolution {
  return shipped.resolveCode(network, code);
}

export function isExitCapable(entry: ContractRegistryEntry): boolean {
  return shipped.isExitCapable(entry);
}

/**
 * The Soroswap contracts a token conversion may invoke on a network: the aggregator, the adapters
 * it dispatches to, and the router (the API builds a single-protocol route as a direct router
 * call). Only entries verified live count; a conversion whose transaction reaches any other
 * contract is refused. Empty when the registry is stale, so conversion fails closed.
 */
export function soroswapConversionContracts(
  network: Network,
  now: Date = new Date()
): { aggregator: string[]; adapters: string[]; routers: string[] } {
  if (!shipped.isRegistryFresh(now)) return { aggregator: [], adapters: [], routers: [] };
  const live = shipped
    .entriesForProtocol(network, "soroswap")
    .filter((e) => shipped.isExitCapable(e));
  const of = (kind: ContractKind): string[] =>
    live.filter((e) => e.kind === kind).map((e) => e.address);
  return { aggregator: of("aggregator"), adapters: of("adapter"), routers: of("router") };
}

/**
 * The xBull PathPayment router a token conversion may invoke on a network: mainnet only, since
 * xBull publishes no testnet deployment. Empty on any network without a live, fresh entry, so a
 * conversion whose transaction reaches any other contract is refused the same way the Soroswap
 * lookup already fails closed.
 */
export function xbullConversionContracts(
  network: Network,
  now: Date = new Date()
): { router: string[] } {
  if (!shipped.isRegistryFresh(now)) return { router: [] };
  return {
    router: shipped
      .entriesForProtocol(network, "xbull")
      .filter((e) => shipped.isExitCapable(e) && e.kind === "router")
      .map((e) => e.address),
  };
}

/** XOXNO's swap aggregator, mainnet only. Fails closed exactly as the xBull lookup does. */
export function xoxnoConversionContracts(
  network: Network,
  now: Date = new Date()
): { router: string[] } {
  if (!shipped.isRegistryFresh(now)) return { router: [] };
  return {
    router: shipped
      .entriesForProtocol(network, "xoxno")
      .filter((e) => shipped.isExitCapable(e) && e.kind === "aggregator")
      .map((e) => e.address),
  };
}
