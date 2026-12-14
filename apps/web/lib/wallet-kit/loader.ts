import type { StellarWalletsKit } from "@creit-tech/stellar-wallets-kit/sdk";
import {
  LocalStorageKeys,
  Networks,
  type ModuleInterface,
} from "@creit-tech/stellar-wallets-kit/types";
import type { Network } from "@/config/networks";
import type { Notice } from "@/lib/i18n/notice";
import { UserFacingError } from "@/lib/utils/user-facing-error";
import { WALLET_KIT_THEME } from "./theme";

export type WalletKit = typeof StellarWalletsKit;

/** What the lazily loaded kit code provides: the kit's singleton, the vetted module list, and the
 *  `buffer` package's `Buffer` for the Ledger libraries. */
export interface WalletKitBundle {
  kit: WalletKit;
  modules: (network: Network) => ModuleInterface[];
  /** Points the modules whose pairing names a network at `network`. */
  setNetwork?: (network: Network) => void;
  Buffer: unknown;
  /** Settles once the given modules can answer whether they are available, or gives up. */
  ready?: (modules: ModuleInterface[]) => Promise<void>;
}

const KIT_NETWORKS: Record<Network, Networks> = {
  mainnet: Networks.PUBLIC,
  testnet: Networks.TESTNET,
};

export const WALLET_KIT_LOAD_FAILED: Notice = { key: "walletKitLoadFailed" };

/** The kit's code could not be loaded or set up, or was asked for before it was. */
export class WalletKitLoadError extends UserFacingError {
  constructor(readonly reason?: unknown) {
    super(WALLET_KIT_LOAD_FAILED);
    this.name = "WalletKitLoadError";
  }
}

/** The one place the wallet kit's code is fetched: never at page load, only on first use. */
export function importWalletKit(): Promise<WalletKitBundle> {
  return Promise.all([
    import("@creit-tech/stellar-wallets-kit/sdk"),
    import("./modules"),
    import("buffer"),
  ]).then(([sdk, modules, buffer]) => ({
    kit: sdk.StellarWalletsKit,
    modules: modules.walletKitModules,
    setNetwork: modules.setWalletConnectNetwork,
    Buffer: buffer.Buffer,
    ready: modules.whenWalletConnectReady,
  }));
}

/**
 * The kit's Ledger libraries (`@ledgerhq/hw-app-str`, `hw-transport`) call a global `Buffer` they
 * never import, and a browser has none. Sets `buffer` as it, only where there is no `Buffer`
 * already, so a runtime's own (Node, Bun) is never replaced.
 */
export function provideBuffer(target: { Buffer?: unknown }, buffer: unknown): void {
  if (target.Buffer === undefined) target.Buffer = buffer;
}

export interface WalletKitLoader {
  /** Loads and initializes the kit once, then sets it to `network` on every call. */
  ensure(network: Network): Promise<WalletKit>;
  /** The initialized kit, or null before a load has finished. */
  current(): WalletKit | null;
  /** Settles once every module can say whether it is available; the picker asks only once, with
   *  a one-second limit, so it waits on this before it opens. Never rejects. */
  pickerReady(): Promise<void>;
}

export function walletKitLoader(importKit: () => Promise<WalletKitBundle>): WalletKitLoader {
  let loading: Promise<WalletKit> | null = null;
  let loaded: WalletKit | null = null;
  let setModulesNetwork: ((network: Network) => void) | undefined;
  let readiness: Promise<void> = Promise.resolve();

  function load(network: Network): Promise<WalletKit> {
    if (loading) return loading;
    const attempt = Promise.resolve()
      .then(importKit)
      .then(({ kit, modules, setNetwork, Buffer, ready }) => {
        provideBuffer(globalThis as { Buffer?: unknown }, Buffer);
        const built = modules(network);
        setModulesNetwork = setNetwork;
        kit.init({ modules: built, network: KIT_NETWORKS[network], theme: WALLET_KIT_THEME });
        readiness = ready ? ready(built).catch(() => {}) : Promise.resolve();
        loaded = kit;
        return kit;
      })
      .catch((cause: unknown) => {
        // A failed load is never kept: the next call tries again from the start.
        if (loading === attempt) loading = null;
        throw new WalletKitLoadError(cause);
      });
    loading = attempt;
    return attempt;
  }

  return {
    ensure: (network) =>
      load(network).then((kit) => {
        kit.setNetwork(KIT_NETWORKS[network]);
        setModulesNetwork?.(network);
        return kit;
      }),
    current: () => loaded,
    pickerReady: () => readiness,
  };
}

/** Whether the kit saved a connected address in this browser, the only case a session restores. */
export function hasStoredWalletSession(): boolean {
  try {
    return !!globalThis.localStorage?.getItem(LocalStorageKeys.activeAddress);
  } catch {
    return false;
  }
}

/** Forgets the saved address without the kit, so a session cannot come back on the next load. */
export function forgetStoredWalletSession(): void {
  try {
    globalThis.localStorage?.removeItem(LocalStorageKeys.activeAddress);
  } catch {
    // Storage that cannot be written holds nothing to restore either.
  }
}
