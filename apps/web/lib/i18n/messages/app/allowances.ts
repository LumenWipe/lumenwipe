import type { AllowanceSource } from "@lumenwipe/types";
import type { Locale } from "@/lib/i18n/locale";

const en = {
  page: {
    back: "Back to account entry",
    title: "Allowance inspector",
    intro:
      "Every live token approval a Stellar account has granted to a contract - a DeFi protocol, or anywhere else. Nothing here is part of closing an account; revoking an allowance only protects your balance from that spender, it never moves your funds.",
    field: "Account to inspect",
    placeholder: "G... (the account to inspect)",
    inspect: "Inspect",
    lookingUp: "Looking up allowances",
    found: (count: number): string =>
      `${count} outstanding ${count === 1 ? "allowance" : "allowances"} found`,
    unconfirmed: "Could not confirm this account",
    unconfirmedBody: (sources: readonly string[]): string =>
      `Nothing outstanding was found, but ${sources.join(" and ")} did not cover everything it looks at. This is not a confirmation that the account is clear.`,
    none: "No outstanding allowances",
    noneBody: "This account has not approved any spender that is currently live.",
  },
  sources: {
    events: "the approval event scan",
    indexer: "the StellarIndex scan",
    registry: "the known-contract scan",
  } satisfies Record<AllowanceSource, string>,
  /** A source this version does not name, read from the API's answer. */
  otherSource: (source: string): string => `the ${source} scan`,
  row: {
    approved: "approved",
    expires: (ledger: number): string => `expires at ledger ${ledger}`,
    expiryUnknown: "expiration unknown",
    revoke: "Revoke",
  },
  revoke: {
    title: "Revoke this allowance",
    done: "Allowance revoked",
    close: "Close",
    token: "Token",
    spender: "Spender",
    amount: "Amount",
    explain: (token: string): string =>
      `This sets the allowance to zero. The spender will no longer be able to move any of your ${token} - this does not affect your balance.`,
    howToSign: "How to sign",
    wallet: "Wallet",
    secretKey: "Secret key",
    walletMismatch: (owner: string): string =>
      `Connected wallet doesn't match this account (${owner}).`,
    gone: (spender: string, token: string): string =>
      `The allowance for ${spender} on ${token} is gone.`,
    finish: "Done",
    revoking: "Revoking…",
    confirm: "Revoke allowance",
  },
};

export type AllowancesCopy = typeof en;

const es: AllowancesCopy = {
  page: {
    back: "Volver a la entrada de la cuenta",
    title: "Inspector de permisos",
    intro:
      "Cada aprobación de token vigente que una cuenta de Stellar le dio a un contrato: un protocolo DeFi o cualquier otro. Nada de esto es parte de cerrar una cuenta; revocar un permiso solo protege tu saldo de ese gastador, nunca mueve tus fondos.",
    field: "Cuenta a inspeccionar",
    placeholder: "G... (la cuenta a inspeccionar)",
    inspect: "Inspeccionar",
    lookingUp: "Buscando permisos",
    found: (count) =>
      `${count} ${count === 1 ? "permiso vigente encontrado" : "permisos vigentes encontrados"}`,
    unconfirmed: "No se pudo confirmar esta cuenta",
    unconfirmedBody: (sources) =>
      `No se encontró nada vigente, pero ${sources.join(" y ")} no cubrió todo lo que revisa. Esto no confirma que la cuenta esté libre de permisos.`,
    none: "No hay permisos vigentes",
    noneBody: "Esta cuenta no aprobó a ningún gastador que esté vigente ahora.",
  },
  sources: {
    events: "el escaneo de eventos de aprobación",
    indexer: "el escaneo de StellarIndex",
    registry: "el escaneo de contratos conocidos",
  },
  otherSource: (source) => `el escaneo de ${source}`,
  row: {
    approved: "aprobado",
    expires: (ledger) => `vence en el ledger ${ledger}`,
    expiryUnknown: "vencimiento desconocido",
    revoke: "Revocar",
  },
  revoke: {
    title: "Revocar este permiso",
    done: "Permiso revocado",
    close: "Cerrar",
    token: "Token",
    spender: "Gastador",
    amount: "Monto",
    explain: (token) =>
      `Esto deja el permiso en cero. El gastador ya no podrá mover nada de tu ${token}; esto no afecta tu saldo.`,
    howToSign: "Cómo firmar",
    wallet: "Billetera",
    secretKey: "Clave secreta",
    walletMismatch: (owner) => `La billetera conectada no coincide con esta cuenta (${owner}).`,
    gone: (spender, token) => `El permiso de ${spender} sobre ${token} ya no existe.`,
    finish: "Listo",
    revoking: "Revocando…",
    confirm: "Revocar el permiso",
  },
};

/** The copy of the allowance inspector, its rows and the revoke dialog. */
export const ALLOWANCES: Record<Locale, AllowancesCopy> = { en, es };
