import type { Locale } from "@/lib/i18n/locale";
import type { StepType } from "@/types/plan";

const en: Record<StepType, string> = {
  NORMALIZE_SIGNERS: "Remove the other keys",
  REVOKE_SPONSORSHIP: "Revoke sponsorships",
  REMOVE_DATA_ENTRIES: "Delete the saved data",
  CANCEL_OFFERS: "Cancel the open orders",
  ADD_TRUSTLINE_FOR_CLAIM: "Add the assets to claim",
  CLAIM_BALANCES: "Claim balances",
  WITHDRAW_POOL_SHARES: "Withdraw from liquidity pools",
  EXIT_POSITIONS: "Exit DeFi positions",
  HANDLE_ASSETS: "Handle assets",
  REMOVE_TRUSTLINES: "Remove the assets from the account",
  CLOSE_ACCOUNT: "Close account",
  MERGE: "Close the account and send the XLM",
};

const es: Record<StepType, string> = {
  NORMALIZE_SIGNERS: "Quitar las otras llaves",
  REVOKE_SPONSORSHIP: "Revocar los patrocinios",
  REMOVE_DATA_ENTRIES: "Borrar los datos guardados",
  CANCEL_OFFERS: "Cancelar las órdenes abiertas",
  ADD_TRUSTLINE_FOR_CLAIM: "Agregar los activos para reclamar",
  CLAIM_BALANCES: "Reclamar los saldos",
  WITHDRAW_POOL_SHARES: "Retirar de los pools de liquidez",
  EXIT_POSITIONS: "Salir de las posiciones de DeFi",
  HANDLE_ASSETS: "Resolver los activos",
  REMOVE_TRUSTLINES: "Quitar los activos de la cuenta",
  CLOSE_ACCOUNT: "Cerrar la cuenta",
  MERGE: "Cerrar la cuenta y enviar los XLM",
};

// Saved receipts carry the English label of the version that wrote them.
export const EARLIER_STEP_LABELS_EN: Partial<Record<StepType, string>> = {
  NORMALIZE_SIGNERS: "Remove signers",
  REMOVE_DATA_ENTRIES: "Remove data",
  CANCEL_OFFERS: "Cancel offers",
  ADD_TRUSTLINE_FOR_CLAIM: "Add trustlines to claim",
  REMOVE_TRUSTLINES: "Remove trustlines",
  MERGE: "Merge account",
};

/** The name of each kind of step, as the plan, the review and the receipt group them. */
export const STEP_LABELS: Record<Locale, Record<StepType, string>> = { en, es };

type PlainStepType = Exclude<StepType, "HANDLE_ASSETS" | "EXIT_POSITIONS" | "WITHDRAW_POOL_SHARES">;

export interface StepPlainCopy {
  lines: Record<PlainStepType, string>;
  cleanupTitle: string;
  cleanupLine: string;
  mergeRelayLine: string;
  details: string;
  batch: (batch: string, total: string) => string;
}

const enPlain: StepPlainCopy = {
  lines: {
    NORMALIZE_SIGNERS: "Only your key keeps access to the account.",
    REVOKE_SPONSORSHIP: "The accounts this one paid the reserve for pay their own.",
    REMOVE_DATA_ENTRIES: "Deletes the data a service saved on the account.",
    CANCEL_OFFERS: "Cancels the buy or sell orders not filled yet.",
    ADD_TRUSTLINE_FOR_CLAIM: "Adds the assets needed to claim the balances waiting for you.",
    CLAIM_BALANCES: "Adds the balances waiting for you to this account.",
    REMOVE_TRUSTLINES: "Removes the assets already at zero, which frees XLM Stellar holds back.",
    CLOSE_ACCOUNT:
      "Does the whole cleanup, changes its other assets to XLM and closes the account in one step. Its XLM goes to the destination.",
    MERGE: "Your account closes and its XLM goes straight to the destination.",
  },
  cleanupTitle: "Clean up the account",
  cleanupLine:
    "Removes everything holding the account open and changes its other assets to XLM. Sending to the exchange is the next step.",
  mergeRelayLine:
    "Your XLM goes through a shared intermediate account, which sends it on to the exchange.",
  details: "Show details",
  batch: (batch: string, total: string): string => `(batch ${batch} of ${total})`,
};

const esPlain: StepPlainCopy = {
  lines: {
    NORMALIZE_SIGNERS: "Solo tu llave queda con permiso sobre la cuenta.",
    REVOKE_SPONSORSHIP: "Las cuentas a las que esta les pagaba la reserva la pagan ellas mismas.",
    REMOVE_DATA_ENTRIES: "Borra los datos que algún servicio guardó en la cuenta.",
    CANCEL_OFFERS: "Cancela las órdenes de compra o venta que todavía no se completan.",
    ADD_TRUSTLINE_FOR_CLAIM:
      "Agrega los activos que hacen falta para reclamar los saldos que te esperan.",
    CLAIM_BALANCES: "Suma a esta cuenta los saldos que te esperan.",
    REMOVE_TRUSTLINES:
      "Quita los activos que ya quedaron en cero, lo que libera XLM que Stellar retiene.",
    CLOSE_ACCOUNT:
      "Hace toda la limpieza, cambia sus otros activos a XLM y cierra la cuenta en un solo paso. Sus XLM van al destino.",
    MERGE: "Tu cuenta se cierra y sus XLM se envían directo al destino.",
  },
  cleanupTitle: "Limpiar la cuenta",
  cleanupLine:
    "Quita todo lo que mantiene la cuenta abierta y cambia sus otros activos a XLM. El envío al exchange es el paso siguiente.",
  mergeRelayLine: "Tus XLM pasan por una cuenta intermedia compartida, que los envía al exchange.",
  details: "Ver detalles",
  batch: (batch, total) => `(lote ${batch} de ${total})`,
};

/** The plain wording the app shows for a step in place of the API's own, which stays in its details. */
export const STEP_PLAIN: Record<Locale, StepPlainCopy> = { en: enPlain, es: esPlain };
