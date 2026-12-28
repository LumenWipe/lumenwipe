import type { Locale } from "@/lib/i18n/locale";
import type { StepType } from "@/types/plan";

const en: Record<StepType, string> = {
  NORMALIZE_SIGNERS: "Remove the other keys",
  REVOKE_SPONSORSHIP: "Revoke sponsorships",
  REMOVE_DATA_ENTRIES: "Delete the saved notes",
  CANCEL_OFFERS: "Cancel the open orders",
  ADD_TRUSTLINE_FOR_CLAIM: "Add the tokens to claim",
  CLAIM_BALANCES: "Claim balances",
  WITHDRAW_POOL_SHARES: "Withdraw from liquidity pools",
  EXIT_POSITIONS: "Exit DeFi positions",
  HANDLE_ASSETS: "Handle assets",
  REMOVE_TRUSTLINES: "Remove the tokens",
  CLOSE_ACCOUNT: "Close account",
  MERGE: "Merge account",
};

const es: Record<StepType, string> = {
  NORMALIZE_SIGNERS: "Quitar las otras llaves",
  REVOKE_SPONSORSHIP: "Revocar los patrocinios",
  REMOVE_DATA_ENTRIES: "Borrar las notas guardadas",
  CANCEL_OFFERS: "Cancelar las órdenes abiertas",
  ADD_TRUSTLINE_FOR_CLAIM: "Agregar los tokens para reclamar",
  CLAIM_BALANCES: "Reclamar los saldos",
  WITHDRAW_POOL_SHARES: "Retirar de los pools de liquidez",
  EXIT_POSITIONS: "Salir de las posiciones de DeFi",
  HANDLE_ASSETS: "Resolver los activos",
  REMOVE_TRUSTLINES: "Quitar los tokens",
  CLOSE_ACCOUNT: "Cerrar la cuenta",
  MERGE: "Cerrar la cuenta y enviar todo",
};

// Saved receipts carry the English label of the version that wrote them.
export const EARLIER_STEP_LABELS_EN: Partial<Record<StepType, string>> = {
  NORMALIZE_SIGNERS: "Remove signers",
  REMOVE_DATA_ENTRIES: "Remove data",
  CANCEL_OFFERS: "Cancel offers",
  ADD_TRUSTLINE_FOR_CLAIM: "Add trustlines to claim",
  REMOVE_TRUSTLINES: "Remove trustlines",
};

/** The name of each kind of step, as the plan, the review and the receipt group them. */
export const STEP_LABELS: Record<Locale, Record<StepType, string>> = { en, es };
