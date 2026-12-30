import { plural, pluralForm } from "@/lib/i18n/format";
import type { Locale } from "@/lib/i18n/locale";
import type { DefiPosition } from "@/types/account";

type PositionKind = DefiPosition["positionType"];

const n = (count: number, one: string, other: string): string =>
  plural("en", count, { one, other });
const nEs = (count: number, one: string, other: string): string =>
  plural("es", count, { one, other });
const formEs = (count: number, one: string, other: string): string =>
  pluralForm("es", count, { one, other });

const en = {
  defiTitle: "DeFi positions",
  summaries: {
    signers: (count: number): string =>
      `${n(count, "extra key", "extra keys")} with access; only yours will remain`,
    sponsorships: (count: number): string =>
      `${n(count, "sponsored entry", "sponsored entries")} on other accounts`,
    data: (count: number): string =>
      `${n(count, "data entry", "data entries")} saved on the account`,
    offers: (count: number): string =>
      n(count, "open buy or sell order", "open buy or sell orders"),
    claims: (count: number): string => n(count, "claimable balance", "claimable balances"),
    positions: (count: number): string => `${n(count, "position", "positions")} detected`,
    positionsUnconfirmed: "Could not be confirmed - verify manually",
    pools: (count: number): string => `${n(count, "pool", "pools")}, withdrawn before the close`,
    assets: (count: number): string => `${n(count, "asset", "assets")} with a balance`,
    trustlines: (count: number): string => `${n(count, "asset", "assets")} added to your account`,
    mergeRelay: "through an intermediate account, in 2 steps",
    mergeDirect: "directly to your destination",
    mergePending: "Destination: to be entered",
  },
  signerWeight: (weight: number): string => `· weight ${weight}`,
  resetThresholds: "Reset authorization thresholds to single-key.",
  sponsored: {
    trustline: (code: string): string => `Trustline for ${code}`,
    poolShare: (pool: string): string => `Share trustline for liquidity pool ${pool}`,
    offer: (id: string): string => `Offer ${id}`,
    data: (name: string): string => `Data entry "${name}"`,
    signer: "Signer",
    account: "Account creation",
    owner: (owner: string): string => `on ${owner}`,
  },
  unreadablePosition: (protocol: string, reason: string): string =>
    `${protocol} position could not be read (${reason}) - verify manually.`,
  poolShares: (shares: string): string => `· ${shares} shares withdrawn`,
  poolRetired: (minimum: string, code: string): string =>
    `${minimum} ${code} retired, as you issue it`,
  poolAtLeast: (minimum: string, code: string): string => `at least ${minimum} ${code}`,
  poolSidesJoin: " and ",
  trustlineBalance: (balance: string): string => `· balance ${balance}`,
  issuedBy: "· issued by",
  issuerAddress: (code: string): string => `${code} issuer address`,
  destination: "Destination:",
  destinationAddress: "destination address",
  mergeRelay:
    "Your destination is an exchange. Your XLM goes first to a shared intermediate account, which sends it on to the exchange. It is a second step on the Stellar network, after the cleanup.",
  mergeDirect:
    "Your account closes and its XLM goes straight to the destination. After that, the account no longer exists on Stellar.",
  mergePending: "The destination is entered after every item above is decided.",
  positions: {
    kinds: {
      supply: "Supply",
      borrow: "Borrow",
      lp: "LP position",
      stake: "Stake",
      cdp: "Vault",
    } satisfies Record<PositionKind, string>,
    backstop: "Backstop deposit",
    asCollateral: (amount: string): string => ` (${amount} as collateral)`,
    apy: (pct: string, paid: boolean): string => `${pct}% APY${paid ? " paid" : ""}`,
    supply: (protocol: string, symbol: string, backstop: boolean): string =>
      `${protocol} supply · ${symbol}${backstop ? " (backstop)" : ""}`,
    borrow: (protocol: string, symbol: string): string => `${protocol} borrow · ${symbol}`,
    lp: (protocol: string, shares: string): string => `${protocol} LP position · ${shares} shares`,
    stake: (protocol: string, amount: string): string => `${protocol} stake · ${amount}`,
    cdp: (protocol: string, denomination: string, collateral: string, debt: string): string =>
      `${protocol} vault · ${denomination} · collateral ${collateral}, debt ${debt}`,
  },
  contents: {
    trustlines: "Assets added (trustlines)",
    offers: "Open orders (offers)",
    data: "Saved data (data entries)",
    signers: "Other keys with access (signers)",
    positions: "DeFi positions",
    octopos: "Verified with OctoPos",
    lumenwipe: "Verified by LumenWipe",
  },
};

export type PlanCopy = typeof en;

const es: PlanCopy = {
  defiTitle: "Posiciones de DeFi",
  summaries: {
    signers: (count) =>
      `${nEs(count, "llave extra", "llaves extra")} con permiso; quedará solo la tuya`,
    sponsorships: (count) =>
      `${nEs(count, "entrada patrocinada", "entradas patrocinadas")} en otras cuentas`,
    data: (count) => `${nEs(count, "dato guardado", "datos guardados")} en la cuenta`,
    offers: (count) =>
      nEs(count, "orden de compra o venta abierta", "órdenes de compra o venta abiertas"),
    claims: (count) => nEs(count, "saldo reclamable", "saldos reclamables"),
    positions: (count) =>
      `${nEs(count, "posición", "posiciones")} ${formEs(count, "detectada", "detectadas")}`,
    positionsUnconfirmed: "No se pudo confirmar: verifícalo a mano",
    pools: (count) => `${nEs(count, "pool", "pools")}, retirados antes del cierre`,
    assets: (count) => `${nEs(count, "activo", "activos")} con saldo`,
    trustlines: (count) => `${nEs(count, "activo agregado", "activos agregados")} a tu cuenta`,
    mergeRelay: "por una cuenta intermedia, en 2 pasos",
    mergeDirect: "directo a tu destino",
    mergePending: "Destino: por ingresar",
  },
  signerWeight: (weight) => `· peso ${weight}`,
  resetThresholds: "Restablecer los umbrales de autorización a una sola clave.",
  sponsored: {
    trustline: (code) => `Trustline de ${code}`,
    poolShare: (pool) => `Trustline de participaciones del pool de liquidez ${pool}`,
    offer: (id) => `Offer ${id}`,
    data: (name) => `Data entry con el nombre "${name}"`,
    signer: "Signer",
    account: "Creación de cuenta",
    owner: (owner) => `en ${owner}`,
  },
  unreadablePosition: (protocol, reason) =>
    `No se pudo leer la posición de ${protocol} (${reason}): verifícala a mano.`,
  poolShares: (shares) => `· ${shares} participaciones retiradas`,
  poolRetired: (minimum, code) =>
    `${minimum} ${code} retirados de circulación, porque tú lo emites`,
  poolAtLeast: (minimum, code) => `al menos ${minimum} ${code}`,
  poolSidesJoin: " y ",
  trustlineBalance: (balance) => `· saldo ${balance}`,
  issuedBy: "· emitido por",
  issuerAddress: (code) => `dirección del emisor de ${code}`,
  destination: "Destino:",
  destinationAddress: "dirección de destino",
  mergeRelay:
    "Tu destino es un exchange. Tus XLM pasan primero por una cuenta intermedia compartida, que los envía al exchange. Es un segundo paso en la red de Stellar, después de la limpieza.",
  mergeDirect:
    "Tu cuenta se cierra y sus XLM se envían directo al destino. Después de eso, la cuenta deja de existir en Stellar.",
  mergePending: "El destino se ingresa cuando decidas cada elemento de arriba.",
  positions: {
    kinds: {
      supply: "Suministro",
      borrow: "Préstamo",
      lp: "Posición de LP",
      stake: "Staking",
      cdp: "Vault",
    },
    backstop: "Depósito de backstop",
    asCollateral: (amount) => ` (${amount} como colateral)`,
    apy: (pct, paid) => `${pct}% APY${paid ? " pagado" : ""}`,
    supply: (protocol, symbol, backstop) =>
      `Suministro en ${protocol} · ${symbol}${backstop ? " (backstop)" : ""}`,
    borrow: (protocol, symbol) => `Préstamo en ${protocol} · ${symbol}`,
    lp: (protocol, shares) => `Posición de LP en ${protocol} · ${shares} participaciones`,
    stake: (protocol, amount) => `Staking en ${protocol} · ${amount}`,
    cdp: (protocol, denomination, collateral, debt) =>
      `Vault de ${protocol} · ${denomination} · colateral ${collateral}, deuda ${debt}`,
  },
  contents: {
    trustlines: "Activos agregados (trustlines)",
    offers: "Órdenes abiertas (offers)",
    data: "Datos guardados (data entries)",
    signers: "Otras llaves con permiso (signers)",
    positions: "Posiciones de DeFi",
    octopos: "Verificado con OctoPos",
    lumenwipe: "Verificado por LumenWipe",
  },
};

/** What the plan lists for the account: its groups, its DeFi positions and what it holds. */
export const PLAN: Record<Locale, PlanCopy> = { en, es };
