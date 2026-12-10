import { message } from "./define";

interface CodeText {
  en: string;
  es: string;
}

/** What each network result code means, keyed by the RPC status or the snake_case result code. */
export const RESULT_CODE_TEXT: Readonly<Record<string, CodeText>> = {
  TIMEOUT: {
    en: "The transaction was not confirmed within the timeout period. It is safe to retry.",
    es: "La transacción no se confirmó dentro del tiempo de espera. Puedes volver a intentarlo sin riesgo.",
  },
  ERROR: {
    en: "The transaction was rejected by the network.",
    es: "La red rechazó la transacción.",
  },
  FAILED: {
    en: "The transaction failed. Check individual operation results.",
    es: "La transacción falló. Revisa el resultado de cada operación.",
  },

  tx_bad_auth: {
    en: "The signatures on this transaction do not reach the signing weight the account requires. Check that every required signer signed it, or that a pasted pre-authorized transaction is the exact one the account authorized.",
    es: "Las firmas de esta transacción no alcanzan el peso de firma que exige la cuenta. Comprueba que firmaron todos los signers necesarios, o que la transacción preautorizada que pegaste es exactamente la que la cuenta autorizó.",
  },
  tx_insufficient_fee: {
    en: "The network did not accept the transaction: its fee is below what the network is charging right now. Nothing changed on the account; retry to build it again at the current fee.",
    es: "La red no aceptó la transacción: su comisión está por debajo de lo que la red cobra ahora mismo. No cambió nada en la cuenta; vuelve a intentarlo para armarla de nuevo con la comisión actual.",
  },
  tx_bad_seq: {
    en: "Sequence number mismatch. Please retry - the account state has changed.",
    es: "El sequence number no coincide. Vuelve a intentarlo: el estado de la cuenta cambió.",
  },
  tx_no_account: {
    en: "The source account does not exist on the network.",
    es: "La cuenta de origen no existe en la red.",
  },
  tx_insufficient_balance: {
    en: "Insufficient XLM balance to cover the transaction fee and reserves.",
    es: "No hay saldo de XLM suficiente para cubrir la comisión de la transacción y las reservas.",
  },
  tx_missing_operation: {
    en: "The transaction has no operations.",
    es: "La transacción no tiene operaciones.",
  },
  tx_too_early: {
    en: "Transaction submitted too early - before its minimum time.",
    es: "La transacción se envió demasiado pronto, antes de su tiempo mínimo.",
  },
  tx_too_late: {
    en: "Transaction expired before it was confirmed. Please retry.",
    es: "La transacción venció antes de confirmarse. Vuelve a intentarlo.",
  },
  tx_internal_error: {
    en: "An internal network error occurred. Please retry.",
    es: "Ocurrió un error interno de la red. Vuelve a intentarlo.",
  },
  tx_bad_auth_extra: {
    en: "The transaction has extra signatures that are not needed.",
    es: "La transacción tiene firmas adicionales que no hacen falta.",
  },
  tx_not_supported: {
    en: "This transaction type is not supported by this network.",
    es: "Esta red no admite este tipo de transacción.",
  },

  op_no_trust: {
    en: "This account does not have a trustline for the specified asset.",
    es: "Esta cuenta no tiene una trustline para el activo indicado.",
  },
  op_low_reserve: {
    en: "Insufficient XLM balance to cover the minimum reserve requirement after this operation.",
    es: "No hay saldo de XLM suficiente para cubrir la reserva mínima después de esta operación.",
  },
  op_sell_no_issuer: {
    en: "The asset issuer account no longer exists - sending balance back is not possible.",
    es: "La cuenta emisora del activo ya no existe, así que no es posible devolverle el saldo.",
  },
  op_no_issuer: {
    en: "The asset issuer account does not exist.",
    es: "La cuenta emisora del activo no existe.",
  },
  op_underfunded: {
    en: "Insufficient balance for this operation.",
    es: "No hay saldo suficiente para esta operación.",
  },
  op_bad_auth: {
    en: "Insufficient authorization for this operation.",
    es: "La autorización no alcanza para esta operación.",
  },
  op_no_destination: {
    en: "The destination account does not exist on this network. Make sure the destination address is funded before merging.",
    es: "La cuenta de destino no existe en esta red. Asegúrate de que la dirección de destino tenga fondos antes de hacer el merge.",
  },
  op_malformed: {
    en: "The operation is malformed. Check that all parameters are valid.",
    es: "La operación está mal formada. Comprueba que todos los parámetros sean válidos.",
  },
  op_already_exist: {
    en: "The destination account already exists (AccountMerge cannot merge into itself).",
    es: "La cuenta de destino ya existe (AccountMerge no puede hacer el merge en sí misma).",
  },
  op_not_authorized: {
    en: "This account does not have authorization to perform this merge.",
    es: "Esta cuenta no tiene autorización para hacer este merge.",
  },

  path_payment_strict_send_too_few_offers: {
    en: "No conversion path found between these assets. The market may have no liquidity - try sending the balance back to the issuer instead.",
    es: "No se encontró una ruta de conversión entre estos activos. Puede que el mercado no tenga liquidez: prueba a devolver el saldo al emisor.",
  },
  path_payment_strict_send_under_dest_min: {
    en: "Slippage too high - received less XLM than the minimum. Please retry.",
    es: "El deslizamiento de precio fue demasiado alto: se recibió menos XLM que el mínimo. Vuelve a intentarlo.",
  },
  path_payment_strict_send_underfunded: {
    en: "Insufficient asset balance for this conversion.",
    es: "No hay saldo suficiente del activo para esta conversión.",
  },
  path_payment_strict_send_src_no_trust: {
    en: "Source account does not have a trustline for the asset being sold.",
    es: "La cuenta de origen no tiene una trustline para el activo que se vende.",
  },
  path_payment_strict_send_src_not_authorized: {
    en: "Source account is not authorized to send this asset.",
    es: "La cuenta de origen no está autorizada a enviar este activo.",
  },
  path_payment_strict_send_no_destination: {
    en: "The destination account does not exist.",
    es: "La cuenta de destino no existe.",
  },
  path_payment_strict_send_no_trust: {
    en: "This account does not have a trustline for the destination asset.",
    es: "Esta cuenta no tiene una trustline para el activo de destino.",
  },
  path_payment_strict_send_not_authorized: {
    en: "This account is not authorized to hold the destination asset.",
    es: "Esta cuenta no está autorizada a tener el activo de destino.",
  },
  path_payment_strict_send_line_full: {
    en: "Destination account's asset limit is full.",
    es: "La cuenta de destino llegó al límite de ese activo.",
  },
  path_payment_strict_send_no_issuer: {
    en: "An asset issuer account no longer exists along the conversion path.",
    es: "Una cuenta emisora de un activo de la ruta de conversión ya no existe.",
  },
  path_payment_strict_send_offer_cross_self: {
    en: "The conversion path crosses one of your own DEX offers.",
    es: "La ruta de conversión cruza una de tus propias offers en el DEX.",
  },
  path_payment_strict_send_malformed: {
    en: "The conversion operation is malformed.",
    es: "La operación de conversión está mal formada.",
  },

  manage_sell_offer_not_found: {
    en: "The offer was not found - it may have been filled or already cancelled.",
    es: "No se encontró la offer: puede que ya se haya ejecutado o cancelado.",
  },
  manage_sell_offer_cross_self: {
    en: "Cancelling this offer would cross another of your own orders.",
    es: "Cancelar esta offer cruzaría otra de tus propias órdenes.",
  },
  manage_sell_offer_sell_no_issuer: {
    en: "The issuer of the asset being sold no longer exists.",
    es: "El emisor del activo que se vende ya no existe.",
  },
  manage_sell_offer_buy_no_issuer: {
    en: "The issuer of the asset being bought no longer exists.",
    es: "El emisor del activo que se compra ya no existe.",
  },
  manage_sell_offer_low_reserve: {
    en: "Insufficient XLM balance to cover the reserve for this offer.",
    es: "No hay saldo de XLM suficiente para cubrir la reserva de esta offer.",
  },
  manage_sell_offer_underfunded: {
    en: "Insufficient balance to cancel this offer.",
    es: "No hay saldo suficiente para cancelar esta offer.",
  },
  manage_sell_offer_line_full: {
    en: "The buying asset trustline is at its limit.",
    es: "La trustline del activo que se compra está en su límite.",
  },
  manage_sell_offer_sell_no_trust: {
    en: "Seller does not have a trustline for the asset being sold.",
    es: "Quien vende no tiene una trustline para el activo que se vende.",
  },
  manage_sell_offer_buy_no_trust: {
    en: "Seller does not have a trustline for the asset being bought.",
    es: "Quien vende no tiene una trustline para el activo que se compra.",
  },
  manage_sell_offer_malformed: {
    en: "The offer operation is malformed.",
    es: "La operación de la offer está mal formada.",
  },

  change_trust_cannot_delete: {
    en: "Cannot remove this trustline - it still has a non-zero balance. Convert or send the remaining balance first.",
    es: "No se puede quitar esta trustline: todavía tiene saldo. Primero convierte o envía el saldo que queda.",
  },
  change_trust_low_reserve: {
    en: "Insufficient XLM to cover the reserve for this trustline change.",
    es: "No hay XLM suficiente para cubrir la reserva de este cambio de trustline.",
  },
  change_trust_self_not_allowed: {
    en: "Cannot create a trustline to your own issued asset.",
    es: "No se puede crear una trustline hacia un activo que emitiste tú.",
  },
  change_trust_trust_line_missing: {
    en: "Cannot remove a trustline that does not exist.",
    es: "No se puede quitar una trustline que no existe.",
  },
  change_trust_not_auth_maintain_liabilities: {
    en: "Trustline deauthorization would violate existing liabilities.",
    es: "Quitar la autorización de la trustline incumpliría obligaciones existentes.",
  },
  change_trust_invalid_limit: {
    en: "The trustline limit is invalid.",
    es: "El límite de la trustline no es válido.",
  },

  account_merge_malformed: {
    en: "The account merge operation is malformed.",
    es: "La operación de merge de la cuenta está mal formada.",
  },
  account_merge_no_account: {
    en: "The destination account does not exist on this network.",
    es: "La cuenta de destino no existe en esta red.",
  },
  account_merge_immutable_set: {
    en: "This account has AUTH_IMMUTABLE set and cannot be merged.",
    es: "Esta cuenta tiene AUTH_IMMUTABLE activado y no se le puede hacer el merge.",
  },
  account_merge_has_sub_entries: {
    en: "This account still has open subentries (trustlines, offers, or data entries) and cannot be merged yet.",
    es: "Esta cuenta todavía tiene subentradas abiertas (trustlines, offers o data entries) y aún no se le puede hacer el merge.",
  },
  account_merge_seqnum_too_far: {
    en: "This account's sequence number is too far ahead for the network to merge it. Retrying does not help: it can be closed only once the network's ledger count catches up.",
    es: "El sequence number de esta cuenta va demasiado adelantado para que la red le haga el merge. Volver a intentarlo no sirve: solo se podrá cerrar cuando el número de ledgers de la red lo alcance.",
  },
  account_merge_dest_full: {
    en: "The destination account's XLM balance would exceed the network maximum.",
    es: "El saldo de XLM de la cuenta de destino superaría el máximo de la red.",
  },
  account_merge_is_sponsor: {
    en: "This account is sponsoring other accounts and cannot be merged until sponsorships are revoked.",
    es: "Esta cuenta patrocina otras cuentas y no se le puede hacer el merge hasta revocar esos patrocinios.",
  },

  set_options_low_reserve: {
    en: "Insufficient XLM to cover the reserve for adding this signer.",
    es: "No hay XLM suficiente para cubrir la reserva de agregar este signer.",
  },
  set_options_bad_flags: {
    en: "Invalid account flags.",
    es: "Los flags de la cuenta no son válidos.",
  },
  set_options_cant_change: {
    en: "Cannot modify account options - AUTH_IMMUTABLE is set.",
    es: "No se pueden modificar las opciones de la cuenta: AUTH_IMMUTABLE está activado.",
  },
  set_options_bad_signer: {
    en: "Invalid signer key.",
    es: "La clave del signer no es válida.",
  },
  set_options_threshold_out_of_range: {
    en: "Threshold value is out of range.",
    es: "El valor del umbral está fuera de rango.",
  },
  set_options_auth_revocable_required: {
    en: "AUTH_REVOCABLE must be set to perform this operation.",
    es: "AUTH_REVOCABLE debe estar activado para hacer esta operación.",
  },

  manage_data_name_not_found: {
    en: "Data entry not found - it may have already been removed.",
    es: "No se encontró la data entry: puede que ya se haya quitado.",
  },
  manage_data_low_reserve: {
    en: "Insufficient XLM to cover the reserve for this data entry.",
    es: "No hay XLM suficiente para cubrir la reserva de esta data entry.",
  },
  manage_data_invalid_name: {
    en: "Invalid data entry name.",
    es: "El nombre de la data entry no es válido.",
  },

  claim_claimable_balance_does_not_exist: {
    en: "This claimable balance no longer exists - it may have already been claimed by another claimant.",
    es: "Este saldo reclamable ya no existe: puede que otro reclamante ya lo haya reclamado.",
  },
  claim_claimable_balance_cannot_claim: {
    en: "This claimable balance has a predicate (e.g. a time lock) that prevents claiming it right now.",
    es: "Este saldo reclamable tiene una condición (por ejemplo, un bloqueo por tiempo) que impide reclamarlo ahora mismo.",
  },
  claim_claimable_balance_line_full: {
    en: "The trustline for the claimed asset is at its limit and cannot receive more.",
    es: "La trustline del activo reclamado está en su límite y no puede recibir más.",
  },
  claim_claimable_balance_no_trust: {
    en: "No trustline exists for the asset in this claimable balance. Establish a trustline first.",
    es: "No hay una trustline para el activo de este saldo reclamable. Primero crea la trustline.",
  },
  claim_claimable_balance_not_authorized: {
    en: "This account is not authorized to receive the asset in this claimable balance.",
    es: "Esta cuenta no está autorizada a recibir el activo de este saldo reclamable.",
  },
  claim_claimable_balance_not_claimant: {
    en: "This account is not listed as a claimant for this balance.",
    es: "Esta cuenta no figura como reclamante de este saldo.",
  },
  claim_claimable_balance_low_reserve: {
    en: "Insufficient XLM to cover the reserve required to claim this balance.",
    es: "No hay XLM suficiente para cubrir la reserva que hace falta para reclamar este saldo.",
  },

  liquidity_pool_withdraw_malformed: {
    en: "The pool withdrawal is malformed.",
    es: "El retiro del pool está mal formado.",
  },
  liquidity_pool_withdraw_no_trust: {
    en: "This account no longer holds shares in the pool - they may have already been withdrawn.",
    es: "Esta cuenta ya no tiene participaciones en el pool: puede que ya se hayan retirado.",
  },
  liquidity_pool_withdraw_underfunded: {
    en: "This account holds fewer pool shares than the withdrawal names. Plan the close again.",
    es: "Esta cuenta tiene menos participaciones del pool de las que indica el retiro. Vuelve a planificar el cierre.",
  },
  liquidity_pool_withdraw_line_full: {
    en: "A trustline of the pool's assets is at its limit and cannot receive the withdrawal.",
    es: "Una trustline de los activos del pool está en su límite y no puede recibir el retiro.",
  },
  liquidity_pool_withdraw_under_minimum: {
    en: "The pool's reserves moved before the withdrawal landed, so it would return less than its minimum. Nothing was withdrawn; build the round again.",
    es: "Las reservas del pool se movieron antes de que el retiro llegara a la red, así que devolvería menos que su mínimo. No se retiró nada; vuelve a armar la ronda.",
  },
  liquidity_pool_withdraw_trustline_frozen: {
    en: "A trustline of the pool's assets is frozen by the network, so the withdrawal cannot run.",
    es: "La red congeló una trustline de los activos del pool, así que el retiro no se puede ejecutar.",
  },

  revoke_sponsorship_does_not_exist: {
    en: "The sponsored entry no longer exists - it may have already been removed.",
    es: "La entrada patrocinada ya no existe: puede que ya se haya quitado.",
  },
  revoke_sponsorship_not_sponsor: {
    en: "This account no longer sponsors that entry - someone else may have already resolved it.",
    es: "Esta cuenta ya no patrocina esa entrada: puede que alguien más ya lo haya resuelto.",
  },
  revoke_sponsorship_low_reserve: {
    en: "The account that owns this entry does not have enough XLM to take over its reserve.",
    es: "La cuenta dueña de esta entrada no tiene XLM suficiente para hacerse cargo de su reserva.",
  },
  revoke_sponsorship_only_transferable: {
    en: "This entry requires a new sponsor to take over before its current sponsorship can be revoked.",
    es: "Esta entrada necesita que un nuevo patrocinador se haga cargo antes de poder revocar su patrocinio actual.",
  },
  revoke_sponsorship_malformed: {
    en: "The sponsorship revocation is malformed.",
    es: "La revocación del patrocinio está mal formada.",
  },
};

/** The plain-language text of submission, lookup, status and delivered answers. */
export const SUBMIT_MESSAGES = {
  "submit.resultCode": message(
    ({ code }: { code: string }) => RESULT_CODE_TEXT[code]!.en,
    ({ code }) => RESULT_CODE_TEXT[code]!.es
  ),
  "submit.resultCodeUnmapped": message(
    ({ code }: { code: string }) => `Transaction failed: ${code.replace(/_/g, " ")}.`,
    ({ code }) => `La transacción falló: ${code.replace(/_/g, " ")}.`
  ),
  "submit.resultCodeUnknown": message(
    ({ code }: { code: string }) => `An unexpected error occurred (code: ${code}).`,
    ({ code }) => `Ocurrió un error inesperado (código: ${code}).`
  ),
  "submit.invalidHash": message(
    () => "The transaction hash must be 64 hex characters.",
    () => "El hash de la transacción debe tener 64 caracteres hexadecimales."
  ),
  "submit.networkUnreadable": message(
    () => "The network could not be read. Retry.",
    () => "No se pudo leer la red. Vuelve a intentarlo."
  ),
  "submit.accountUnreadable": message(
    () => "The account could not be read. Retry.",
    () => "No se pudo leer la cuenta. Vuelve a intentarlo."
  ),
  "submit.invalidSignature": message(
    () => "The transaction is missing a valid signature.",
    () => "A la transacción le falta una firma válida."
  ),
  "submit.pending": message(
    () =>
      "The transaction was submitted and is not confirmed yet. Look it up by hash before doing anything else.",
    () =>
      "La transacción se envió y todavía no está confirmada. Búscala por su hash antes de hacer cualquier otra cosa."
  ),
  "submit.undecodable": message(
    () => "The transaction envelope could not be decoded.",
    () => "No se pudo decodificar el envelope de la transacción."
  ),
  "submit.failed": message(
    () => "Failed to submit the transaction.",
    () => "No se pudo enviar la transacción."
  ),
};
