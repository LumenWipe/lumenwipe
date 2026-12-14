import {
  WalletConnectModule,
  WalletConnectTargetChain,
  WALLET_CONNECT_ID,
} from "@creit-tech/stellar-wallets-kit/modules/wallet-connect";
import { FreighterModule, FREIGHTER_ID } from "@creit-tech/stellar-wallets-kit/modules/freighter";
import { xBullModule, XBULL_ID } from "@creit-tech/stellar-wallets-kit/modules/xbull";
import { AlbedoModule, ALBEDO_ID } from "@creit-tech/stellar-wallets-kit/modules/albedo";
import { RabetModule, RABET_ID } from "@creit-tech/stellar-wallets-kit/modules/rabet";
import { HanaModule, HANA_ID } from "@creit-tech/stellar-wallets-kit/modules/hana";
import { LedgerModule, LEDGER_ID } from "@creit-tech/stellar-wallets-kit/modules/ledger";
import type { TWalletConnectModuleParams } from "@creit-tech/stellar-wallets-kit/modules/wallet-connect";
import type { ModuleInterface } from "@creit-tech/stellar-wallets-kit/types";
import type { Network } from "@/config/networks";
import { walletConnectMetadata, walletConnectProjectId } from "./wallet-connect-config";

/**
 * LOBSTR's own browser-extension module is intentionally excluded: LOBSTR's browser
 * extension is unreliable in practice and not something we can vouch for signing
 * against. LOBSTR mobile is reachable through the WalletConnect module instead. This
 * is a deliberate whitelist, not `defaultModules()` minus Lobstr - the kit ships 13
 * default modules today (most unreviewed by us); add a new one here only after
 * vetting it, never automatically.
 *
 * Ledger is in it: its module talks to the device over WebUSB (opened only on the signing routes,
 * config/security-headers.mjs), its constructor does nothing, and it needs the `Buffer` global the
 * loader sets before the kit starts. Trezor is excluded: its module calls `TrezorConnect.init` in
 * its constructor, which needs a manifest with a contact email and loads Trezor Connect from
 * connect.trezor.io on every page (a new script and frame origin under the CSP), before the user
 * picks any wallet.
 *
 * Note: We import and instantiate only the vetted module classes directly,
 * rather than using `defaultModules({ filterBy })`, because the latter eagerly
 * constructs every default module upfront - including ones like BitgetModule that
 * read `window` in their constructor, which throws outside a browser environment
 * (unit tests, SSR). Manual construction of only the vetted modules avoids this.
 */
export const ALLOWED_DEFAULT_MODULE_IDS: readonly string[] = [
  FREIGHTER_ID,
  XBULL_ID,
  ALBEDO_ID,
  RABET_ID,
  HANA_ID,
  LEDGER_ID,
];

export function vettedDefaultModules(): ModuleInterface[] {
  return [
    new FreighterModule(),
    new xBullModule(),
    new AlbedoModule(),
    new RabetModule(),
    new HanaModule(),
    new LedgerModule(),
  ];
}

/** WalletConnect wallets that sign Stellar transactions; the registry lists hundreds that do not. */
export const STELLAR_WALLET_CONNECT_IDS: readonly string[] = [
  "997a355c8f682468706a76cff1b004a7115f505fb962dac54b6e9b442dd1c380", // Varial
  "76a3d548a08cf402f5c7d021f24fd2881d767084b387a5325df88bc3d4b6f21b", // LOBSTR
  "9c78aee7d8a771255942334d06d2cbab89e2178ee49fee4ea3b6c78032fcac76", // Scopuly
];

type AppKitOptions = NonNullable<TWalletConnectModuleParams["appKitOptions"]>;

// The module spreads these over its own AppKit defaults, so a partial set is enough.
export const WALLET_CONNECT_APP_KIT_OPTIONS = {
  includeWalletIds: [...STELLAR_WALLET_CONNECT_IDS],
  featuredWalletIds: [...STELLAR_WALLET_CONNECT_IDS],
  allWallets: "ONLY_MOBILE",
  enableWalletGuide: false,
  themeMode: "dark",
  themeVariables: {
    "--w3m-font-family": "var(--font-body, system-ui), system-ui, sans-serif",
    "--w3m-accent": "#00B0F0",
    "--w3m-border-radius-master": "2px",
  },
} satisfies Partial<AppKitOptions>;

const WALLET_CONNECT_CHAINS: Record<Network, WalletConnectTargetChain> = {
  mainnet: WalletConnectTargetChain.PUBLIC,
  testnet: WalletConnectTargetChain.TESTNET,
};

export function walletConnectParams(
  projectId: string,
  network: Network
): TWalletConnectModuleParams {
  return {
    projectId,
    metadata: walletConnectMetadata(),
    allowedChains: [WALLET_CONNECT_CHAINS[network]],
    appKitOptions: WALLET_CONNECT_APP_KIT_OPTIONS as AppKitOptions,
  };
}

let activeParams: TWalletConnectModuleParams | null = null;

/**
 * The module reads `allowedChains` from these params at each pairing and requires every chain
 * listed, so it holds only the current network: listing both would turn away single-network wallets.
 */
export function setWalletConnectNetwork(
  network: Network,
  params: TWalletConnectModuleParams | null = activeParams
): void {
  if (params) params.allowedChains = [WALLET_CONNECT_CHAINS[network]];
}

/**
 * Waits, up to `timeoutMs`, for the WalletConnect module's pairing client, which connects to
 * the relay after the module is built. Opened before then, the picker lists WalletConnect as a
 * wallet to install. Never rejects.
 */
export async function whenWalletConnectReady(
  modules: ModuleInterface[],
  timeoutMs = 5000,
  stepMs = 100
): Promise<void> {
  const walletConnect = modules.find((m) => m.productId === WALLET_CONNECT_ID);
  if (!walletConnect) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await walletConnect.isAvailable().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

/**
 * Full module list for `StellarWalletsKit.init`. WalletConnect is included only when
 * a project ID is configured - without it, LOBSTR (reachable only via WalletConnect)
 * is unavailable but the vetted extension wallets and Ledger still work.
 *
 * This must never throw: it runs when the kit first loads, and a throw fails that load,
 * leaving no wallet at all on the account-entry route or `/execute` (the secret-key
 * fallback on the screen where funds get closed still works).
 */
export function walletKitModules(network: Network): ModuleInterface[] {
  const projectId = walletConnectProjectId();
  const modules: ModuleInterface[] = [...vettedDefaultModules()];
  if (projectId) {
    activeParams = walletConnectParams(projectId, network);
    modules.push(new WalletConnectModule(activeParams));
  }
  return modules;
}
