import type { Locale } from "@/lib/i18n/locale";
import type { StepType } from "@/types/plan";

const en: Record<StepType, string> = {
  NORMALIZE_SIGNERS: "Remove signers",
  REVOKE_SPONSORSHIP: "Revoke sponsorships",
  REMOVE_DATA_ENTRIES: "Remove data",
  CANCEL_OFFERS: "Cancel offers",
  ADD_TRUSTLINE_FOR_CLAIM: "Add trustlines to claim",
  CLAIM_BALANCES: "Claim balances",
  WITHDRAW_POOL_SHARES: "Withdraw from liquidity pools",
  EXIT_POSITIONS: "Exit DeFi positions",
  HANDLE_ASSETS: "Handle assets",
  REMOVE_TRUSTLINES: "Remove trustlines",
  CLOSE_ACCOUNT: "Close account",
  MERGE: "Merge account",
};

const es: Record<StepType, string> = {
  NORMALIZE_SIGNERS: "Quitar los signers",
  REVOKE_SPONSORSHIP: "Revocar los patrocinios",
  REMOVE_DATA_ENTRIES: "Quitar los datos",
  CANCEL_OFFERS: "Cancelar las offers",
  ADD_TRUSTLINE_FOR_CLAIM: "Agregar trustlines para reclamar",
  CLAIM_BALANCES: "Reclamar los saldos",
  WITHDRAW_POOL_SHARES: "Retirar de los pools de liquidez",
  EXIT_POSITIONS: "Salir de las posiciones de DeFi",
  HANDLE_ASSETS: "Resolver los activos",
  REMOVE_TRUSTLINES: "Quitar las trustlines",
  CLOSE_ACCOUNT: "Cerrar la cuenta",
  MERGE: "Hacer el merge de la cuenta",
};

/** The name of each kind of step, as the plan, the review and the receipt group them. */
export const STEP_LABELS: Record<Locale, Record<StepType, string>> = { en, es };
