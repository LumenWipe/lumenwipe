import type { Locale } from "@/lib/i18n/locale";
import type { CosignArtifactErrorCode } from "@/lib/cosign/artifact";
import type { CosignRefusal, CosignUnavailable } from "@/lib/cosign/merge";
import type { StationRefusal } from "@/lib/cosign/station-checks";
import type { SnapshotProblem } from "@/lib/session/decision-snapshot";
import type { RevokeAllowanceVerificationErrorCode } from "@/lib/stellar/verify-revoke-allowance";

/** Where a failure happened, which picks the sentence an unknown error falls back to. */
export type ErrorContext = "analyze" | "review" | "execute" | "wallet" | "generic";

/** Every code but the one whose sentence carries a count. */
export type RevokeRefusal = Exclude<RevokeAllowanceVerificationErrorCode, "revoke_operation_count">;

const unit = (count: number, one: string, other: string): string =>
  `${count} ${count === 1 ? one : other}`;

const FALLBACK: Record<ErrorContext, string> = {
  analyze: "We couldn't analyze this account right now. Please try again.",
  review: "We couldn't prepare this step. Please go back, check your details and try again.",
  execute:
    "The close could not be completed. Check your account if you're unsure what happened, then try again - the close picks up where it stopped.",
  wallet: "We couldn't reach your wallet. Make sure it's unlocked and try again.",
  generic: "Something went wrong. Please try again.",
};

const RESET_REASON: Record<SnapshotProblem, string> = {
  unreadable: "this tab's saved choices could not be read",
  otherVersion: "this tab's saved choices are from another version of LumenWipe",
  otherAccount: "this tab's saved choices are for another account",
  nothingSaved: "this tab had no saved choices to restore",
};

const REVOKE: Record<RevokeRefusal, string> = {
  revoke_expiry_missing:
    "This transaction never expires, so it could be submitted long after you approved it.",
  revoke_expiry_too_far: "This transaction stays valid for far longer than a revocation needs.",
  revoke_transaction_source_mismatch:
    "This transaction is not sourced from the account being revoked for.",
  revoke_memo_present: "This transaction carries a memo, which a revocation never needs.",
  revoke_fee_above_cap: "This transaction's fee is higher than a revocation should ever need.",
  revoke_operation_source_mismatch: "The operation does not act as the account being revoked for.",
  revoke_not_invocation: "This transaction does not invoke a contract.",
  revoke_token_mismatch: "This transaction does not touch the expected token contract.",
  revoke_function_not_approve: "This transaction does not call approve, so it is not a revocation.",
  revoke_approve_args_mismatch:
    "This transaction does not revoke the expected spender's allowance on this token.",
  revoke_auth_beyond_self: "This transaction authorizes more than the account's own revocation.",
  revoke_auth_nested:
    "This transaction authorizes a nested call, which a plain revocation never needs.",
  revoke_address_unsupported:
    "This transaction references an address form that cannot be verified.",
  revoke_foreign_account:
    "This transaction references an account other than the one being revoked for.",
  revoke_foreign_contract:
    "This transaction references a contract other than the token or the spender.",
};

const COSIGN_REFUSED: Record<CosignRefusal, string> = {
  otherAccount: "This response is for another account or network.",
  otherRound:
    "This response is for another transaction. Ask the cosigner to sign the current request.",
  unknownKey:
    "This response carries a signature that is not from one of this account's signers, so none of it was used.",
  duplicate: "This response repeats a signature that is already collected, so none of it was used.",
  tooMany: "This step cannot carry that many signatures.",
  impossible:
    "These signatures cannot be combined: with the master key's signature required on this step, one of them would go unused, which the network refuses. Rebuild the step and collect signatures from cosigners whose keys reach the signing weight with the master key only when all of them sign. If no set of this account's keys does that, the account cannot be closed this way.",
  signersChanged: "This account's signers changed since this step was built. Rebuild the step.",
};

const COSIGN_UNAVAILABLE: Record<CosignUnavailable, string> = {
  notPinned: "This step was not checked in a way another device can rely on.",
  notNormalization: "Only the step that removes the other signers can be signed on another device.",
  noMaster: "Sign this step with the master key here first, then export it.",
  expiring: "This step expires too soon to be signed on another device. Rebuild it.",
};

const STATION_REFUSED: Record<StationRefusal, string> = {
  network: "This request is for another network.",
  account: "This request is for another account.",
  sequence: "This transaction can no longer be used.",
  expiresSoon: "This request expires too soon. Ask for a new one.",
  notYetValid: "This request is not valid yet. Ask for a new one.",
  notNormalization: "This step cannot be signed on another device.",
  closeBlocked:
    "This account has a setting that permanently stops it from being closed, so this step cannot be signed here.",
  masterWeightZero:
    "The master key on this account has weight 0. Removing the other signers would leave no key able to act on the account, so this step cannot be signed.",
  unreachable:
    "This account's signers cannot reach the weight this step needs, so it can never be completed. Do not sign.",
  fingerprint: "The characters do not match. Do not sign. Check them with the initiator.",
  notSigner: "This key is not one of the account's signers.",
  tooLittleTime: "Too little time is left. Ask for a new request.",
  notApproved: "The signed transaction does not match what you approved.",
  alreadySigned: "This request already carries signatures. Ask for a new one.",
};

const COSIGN_FILE: Record<CosignArtifactErrorCode, string> = {
  too_large: "This file is too large to be a LumenWipe cosign file.",
  not_json: "This is not a LumenWipe cosign file.",
  unknown_field: "This cosign file has a field LumenWipe does not accept.",
  missing_field: "This cosign file is missing a field.",
  duplicate_field: "This cosign file repeats a field.",
  wrong_type: "This cosign file has a field of the wrong kind.",
  unknown_format: "This is not a LumenWipe cosign file.",
  unknown_version: "This cosign file is from a version LumenWipe does not support.",
  unknown_direction: "This cosign file is neither a request nor a response.",
  wrong_direction: "This is a cosign file of the other kind. Check which file you imported.",
  unknown_network: "This cosign file names a network LumenWipe does not support.",
  invalid_account: "This cosign file does not name a valid Stellar account.",
  invalid_envelope: "This cosign file does not hold a readable transaction.",
  fee_bump: "This cosign file holds a fee-bump transaction, which cannot be cosigned.",
  request_signed: "This request already carries signatures. Ask for a new one.",
  response_unsigned: "This response carries no signature.",
};

const en = {
  fallback: ({ context }: { context: ErrorContext }): string => FALLBACK[context],
  declinedConnection:
    "You declined the connection request in your wallet, so it was not connected. Approve it when you're ready to continue.",
  declinedTransaction:
    "You declined the request in your wallet. This transaction was not signed or sent - approve it when you're ready to continue.",
  verificationFailed:
    "This transaction doesn't match what you approved, so it was not signed or sent. Contact support if it keeps happening.",
  walletTimedOut:
    "Your wallet didn't respond in time, so this transaction was not signed or sent. Close the earlier prompt in your wallet before you try again: a signature given there now will not be used. You can also change wallet or key.",
  keptRoundDeclined:
    "You declined the request in your wallet, so this transaction was not sent. The signatures already collected on it are kept: sign again or connect another signer to continue.",
  keptRoundTimedOut:
    "Your wallet didn't respond in time, so this transaction was not sent. The signatures already collected on it are kept. Close the earlier prompt in your wallet before you sign again: a signature given there now will not be used.",
  mergeConfirmExpired:
    "The confirmation took too long and this transaction was close to expiring, so LumenWipe stopped before asking for a signature. Press Retry to build a fresh one.",
  relayBalanceChanged:
    "Your account's balance changed after this transaction was prepared, so it was not sent. Press Retry to build a fresh one with your whole balance.",
  pendingRoundExpired:
    "The partly signed transaction expired before it had enough signing weight, so it was not sent. Retry to build a new transaction: each signer will be asked to sign it again.",
  signerReleased:
    "Signing stopped because the signer was cleared. Enter or connect a signer to continue.",
  walletAccountMismatch: ({ reported, expected }: { reported: string; expected: string }): string =>
    `Your wallet signed with a different account (${reported}). Switch your wallet to ${expected}, or disconnect it and choose a wallet that holds one of this account's signers.`,
  walletWrongNetwork: ({ network }: { network: string }): string =>
    `Your wallet signed for a different network than this page. Switch your wallet to ${network} and try again.`,
  walletWrongNetworkUnknown:
    "Your wallet signed for a different network than this page. Switch your wallet to this page's network and try again.",
  walletNetworkChanged: ({ network }: { network: string }): string =>
    `Your wallet is now on a different network than this page, so the wallet was not asked to sign. Switch it to ${network}, then retry.`,
  walletNetworkUnconfirmed: ({ network }: { network: string }): string =>
    `Your wallet's network needs confirming again, so the wallet was not asked to sign. Confirm it is set to ${network}, then retry.`,
  walletSessionChanged:
    "Your wallet session changed before this signature, so the wallet was not asked to sign. Reconnect your wallet, then retry.",
  clockHint: "If this keeps happening, check that your device's clock is set correctly.",
  walletUnsupported:
    "Your wallet can't sign this transaction. Change to another wallet or your secret key, then try again.",
  ledgerHashSigningOff:
    "Turn on Blind signing in the Stellar app's settings on your Ledger, then try again. This transaction was not signed.",
  ledgerOpenApp: "Open the Stellar app on your Ledger, then try again.",
  ledgerLocked: "Unlock your Ledger and open the Stellar app, then try again.",
  ledgerNoWebUsb:
    "This browser can't reach a Ledger over USB. Use Chrome or Edge on a computer, then try again.",
  ledgerBusy:
    "Your Ledger is still busy with an earlier request. Finish or reject it on the device, then try again.",
  ledgerInUse:
    "Another app or tab is using your Ledger. Close Ledger Live or the other tab, then try again.",
  ledgerDisconnected:
    "Your Ledger was disconnected. Plug it in, open the Stellar app, then try again.",
  ledgerNotChosen:
    "No Ledger was chosen in the browser's device prompt. Plug in your Ledger, open the Stellar app, then try again.",
  ledgerAccountNotLoaded:
    "This account is not loaded from your Ledger in this browser. Disconnect, connect your Ledger again and choose the account, then try again.",
  ledgerWrongKey:
    "Your Ledger signed with a different key than this account's, so nothing was used. Check that this is the device, and the passphrase, that hold this account, then try again.",
  ledgerHashNext:
    "Your Ledger could not show this whole transaction, so it was not signed. Try again to sign it by its hash: before you approve, check that the hash on the device starts and ends with the characters shown here. Blind signing must be on in the Stellar app's settings.",
  ledgerCannotShow:
    "Your Ledger could not show this transaction, so it was not signed. Update the Stellar app on the device with Ledger Live, or sign with another wallet or your secret key.",
  walletProblem:
    "Your wallet ran into a problem and did not sign. Open it, check it's unlocked, then try again.",
  walletIncomplete:
    "Your wallet could not complete the request and did not sign. Open it and try again.",
  walletLocked: "Your wallet is locked. Unlock it and try again.",
  walletNotFound:
    "We couldn't find your wallet. Make sure the extension is installed and connected, then try again.",
  walletSlow: "Your wallet didn't respond in time. Open it, then try again.",
  walletOtherNetwork:
    "Your wallet is connected on the other network. Disconnect it, then connect it again here.",
  notAuthorized: "The service couldn't authorize this request. Please try again shortly.",
  notFoundOnNetwork:
    "We couldn't find that on this network. Check the address and the selected network.",
  tooManyRequests: "Too many requests right now.",
  dailyLimitReached: "The daily limit for these requests has been reached.",
  unavailable: "The service is temporarily unavailable. Please try again in a moment.",
  providerBusy:
    "The service LumenWipe reads the Stellar network through is busy or not answering right now. This is not a problem with your connection.",
  refreshBusy:
    "The plan could not be checked again because the service LumenWipe reads the Stellar network through is busy or not answering, so signing has not started. This is not a problem with your connection.",
  refreshLimited: "The plan could not be checked again, so signing has not started.",
  retryMoment: "Try again in a moment.",
  retrySeconds: ({ count }: { count: number }): string =>
    `Try again in about ${unit(count, "second", "seconds")}.`,
  retryMinutes: ({ count }: { count: number }): string =>
    `Try again in about ${unit(count, "minute", "minutes")}.`,
  retryHours: ({ count }: { count: number }): string =>
    `Try again in about ${unit(count, "hour", "hours")}.`,
  autoRetryNow: "LumenWipe will try again on its own now.",
  autoRetryIn: ({ count }: { count: number }): string =>
    `LumenWipe will try again on its own in about ${unit(count, "second", "seconds")}.`,
  unreachable: "We couldn't reach the service. Please check your connection and try again.",
  unconfirmed:
    "This transaction is not confirmed yet, and your account may already be closed. Check again before doing anything else.",
  stillUnconfirmed:
    "Still not confirmed. The network has no answer for this transaction yet, so check again in a moment.",
  closeFinished: "This close is finished: the merge you signed is confirmed on the network.",
  reviewRestored:
    "The page was reloaded, so the plan is being built again from your account as it is now. Your choices for this account were kept in this tab: check them, then continue to review.",
  choicesRestored:
    "Your earlier choices for this account were kept in this tab. Check them before you continue.",
  reviewReset: ({ reason }: { reason: SnapshotProblem }): string =>
    `Your review was reset because the page was reloaded: ${RESET_REASON[reason]}. Make your choices again, then continue to review.`,
  choicesReset: ({ reason }: { reason: SnapshotProblem }): string =>
    `Your choices were reset because ${RESET_REASON[reason]}. Make them again before you continue.`,
  closeChoicesRestored:
    "Your answers from the close you started were kept in this browser. Check them before you continue. Confirmations are never kept: confirm the destination again, and any other confirmation the close needs is asked again below.",
  confirmationsAskedAgain:
    "Confirmations that give value up are not kept across a reload: any DeFi position check and any position left behind is asked again below.",
  changedAssets: ({ assets }: { assets: readonly string[] }): string =>
    `These assets changed since you chose what to do with them, so they need an answer again: ${assets.join(", ")}.`,
  goneRecordCleared:
    "This account no longer exists on the network, so this browser's saved record of a close for it was removed. Look the account up on an explorer to see what happened to it.",
  closeInterrupted:
    "This close was interrupted because another account was started in this tab, so nothing more was sent for it.",
  hashNotKept:
    "This browser could not save the details needed to check this transaction if the page is lost, so it was held back. Allow this site to store data, then try again.",
  signedNotApproved: "The signed transaction does not match what you approved.",
  noNewSignature:
    "This signer didn't add a new signature. If you already signed with this key, connect a different signer.",
  outcomeHeld:
    "This account has a transaction whose outcome is unknown, and a revoke would use the same sequence number, so nothing was signed or sent. Open the close page on this network and choose Check again first.",
  confirmHeld:
    "This account has a transaction whose outcome is unknown, so this plan was not started. Open the start page on this network and choose Check again first.",
  confirmUnchecked:
    "The saved state of this close could not be checked, so this plan was not started. Try again.",
  confirmNotSaved:
    "This close is no longer the one open in this tab, so it was not saved and this confirm did not start it. Review the plan again before you continue.",
  confirmSaveFailed:
    "This browser could not save the close, so this confirm did not start it. A close needs this browser's storage to keep track of any transaction whose outcome is not known yet. Allow this site to store data, then try again.",
  planRefreshFailed:
    "The plan could not be checked again just now, so signing has not started. Check your connection and try again.",
  planRefreshUnusable:
    "The plan could not be checked again just now, so signing has not started. Try again in a moment.",
  planNeedsAnswers:
    "Something on the account changed and needs an answer before this close can go on. Go back to decide what happens to it.",
  planReviewLeft:
    "The review changed while the plan was being checked, so signing has not started. Review the plan again before you continue.",
  planFloorMissing:
    "A swap in this plan has no minimum amount recorded, so what it delivers cannot be checked. Go back to choose again what happens to that asset.",
  planFeesUnreadable:
    "The plan's network fees could not be read, so signing has not started. Try again in a moment.",
  planNotComparable:
    "This plan could not be compared with the one you reviewed. Go back to decide, then review it again.",
  planHoldingsChanged:
    "What the account holds changed since this plan was prepared, so its choices need to be made again. Go back to decide what happens to each item.",
  progressNotSaved:
    "This browser could not save the progress of this close. Signing goes on, but if this page is lost the start page may not show how far the close got.",
  noMergeConfirmed:
    "The service reported this close as finished, but no confirmed transaction merged this account, so it is not closed. Look the account up on an explorer, then try again.",
  checkFailed:
    "That transaction failed on the network. Look at your account on an explorer, then resume the close.",
  preimageExposed:
    "That transaction carried your preimage, so treat it as public: anyone who read it holds that signer's weight until the signer is removed. Do not assume this is harmless. Removing the signer is the next thing to do.",
  refused: ({ retrySafe }: { retrySafe: boolean }): string =>
    `Its operations did not take effect${retrySafe ? ", so it is safe to retry." : "."}`,
  accountGone:
    "This account is no longer on the network, and this close could not confirm that it was what removed it. Look the account up on an explorer to see what happened.",
  defiConfirmationNeeded:
    "Retrying will not get past this. To continue, leave this page, analyze the account again and confirm what its trustlines are for.",
  lastUnconfirmed: ({ retrySafe }: { retrySafe: boolean }): string =>
    `The last transaction could not be confirmed, so check it on the explorer${retrySafe ? "; retrying is also safe, because LumenWipe re-reads your account first and never sends a confirmed transaction twice." : "."}`,
  confirmedSoFar: ({
    confirmed,
    total,
    closed,
  }: {
    confirmed: number;
    total: number;
    closed: boolean;
  }): string =>
    closed
      ? `${confirmed} of ${total} plan steps are already confirmed, so your account is closed.`
      : `${confirmed} of ${total} plan steps are already confirmed, so your account is partly closed and still open.`,
  noNewSent: "No new transaction was sent.",
  safeToRetry: "It is safe to retry.",
  closeNotConverged: ({ rounds, bound }: { rounds: number; bound: number }): string =>
    `The close needed more steps than expected (${rounds} of at most ${bound}). Check your account, then try again - the close picks up where it stopped.`,
  closeEmptyBatch:
    "The close stopped because the service reported more steps but had nothing to sign. Check your account, then try again - the close picks up where it stopped.",
  closeOutcomeUnknown:
    "This transaction is not confirmed yet. Your account may already be closed, so check again before doing anything else.",
  revokeRefused: ({ code }: { code: RevokeRefusal }): string => REVOKE[code],
  revokeOperationCount: ({ count }: { count: number }): string =>
    `This transaction has ${count} operations; a revocation has exactly one.`,
  preimageKeepsSigner:
    "This transaction was not signed or sent. This preimage can't be used for this step: the step doesn't remove its signer, so the preimage would stay valid on the account once it is published. This step needs another signer.",
  thresholdsNotReset:
    "Nothing was submitted and your funds stay where they are. This step removes signers without resetting the account's thresholds, so the master key alone could not act on the account afterwards.",
  masterMustSign:
    "Nothing was submitted and your funds stay where they are. This step must include the account's master key, because the other signers are removed before the merge.",
  preAuthInvalid:
    "This does not look like a valid transaction. Paste the exact XDR you pre-authorized.",
  preAuthFeeBump:
    "A fee-bump transaction cannot be used here - paste the inner transaction you pre-authorized.",
  preAuthHashMismatch:
    "This transaction's hash does not match the pre-auth-tx signer's key. Double-check you pasted the exact transaction you pre-authorized for this close.",
  preimageNotHex:
    "Enter the preimage as a hex-encoded value (0-9, a-f), with an even number of characters.",
  preimageTooLong: "The preimage is too long - it must be at most 64 bytes.",
  preimageMismatch:
    "This preimage does not hash to the signer's key. Double-check what you entered.",
  cosignedMismatch: "The co-signed transaction does not match what you approved.",
  relayNoSignature: "The intermediate account did not add its signature.",
  sponsorNoFeeBump: "The sponsor did not return a fee-bump transaction.",
  sponsoredMismatch: "The sponsored transaction does not match what you approved.",
  sponsorDroppedSignature: "The sponsor dropped a signature already on this transaction.",
  sponsorNoSignature: "The sponsor did not add its signature.",
  noTimeLimit: "This transaction has no time limit, so it was not sent. Nothing changed.",
  mayBeOnNetwork: ({ hash }: { hash: string }): string =>
    `This transaction may already be on the network. Look up ${hash} on an explorer before trying again.`,
  stepStillRunning:
    "Another step of this close is still running. Wait for it to finish, then try again.",
  sponsorFeeFailed: "Failed to obtain a sponsored fee for this transaction.",
  sponsorNoTransaction: "The sponsor endpoint returned no transaction.",
  submitFailed: "Failed to submit the transaction.",
  submitUnconfirmed:
    "The transaction was submitted but we could not confirm it. Check your account before trying again.",
  networkConnectFailed: "Failed to connect to the Stellar network. Please try again.",
  walletKitLoadFailed: "The wallet connection could not load. Check your connection and try again.",
  pollarLoadFailed:
    "Google, GitHub and email sign-in could not load. Check your connection and try again.",
  ownerWalletNeeded: "Connect the wallet that owns this account first.",
  ownerKeyMismatch: "That secret key does not match the account this allowance belongs to.",
  noTransactionToSign: "The server returned no transaction to sign.",
  signerAddedNothing: "The signer did not add a signature.",
  allowancesReadFailed: "Failed to read allowances for this account.",
  allowancesAddressInvalid: "Enter a valid Stellar account address (G...).",
  allowancesOffline: "Failed to read allowances. Please check your connection and try again.",
  cosignRefused: ({ reason }: { reason: CosignRefusal }): string => COSIGN_REFUSED[reason],
  cosignUnavailable: ({ reason }: { reason: CosignUnavailable }): string =>
    COSIGN_UNAVAILABLE[reason],
  stationRefused: ({ reason }: { reason: StationRefusal }): string => STATION_REFUSED[reason],
  cosignFile: ({ code }: { code: CosignArtifactErrorCode }): string => COSIGN_FILE[code],
};

export type ErrorCopy = typeof en;

const FALLBACK_ES: Record<ErrorContext, string> = {
  analyze: "No pudimos analizar esta cuenta en este momento. Vuelve a intentarlo.",
  review: "No pudimos preparar este paso. Vuelve atrás, revisa tus datos y vuelve a intentarlo.",
  execute:
    "No se pudo completar el cierre. Revisa tu cuenta si no sabes bien qué pasó y vuelve a intentarlo: el cierre continúa donde se detuvo.",
  wallet:
    "No pudimos conectar con tu billetera. Asegúrate de que esté desbloqueada y vuelve a intentarlo.",
  generic: "Algo salió mal. Vuelve a intentarlo.",
};

const RESET_REASON_ES: Record<SnapshotProblem, string> = {
  unreadable: "no se pudieron leer las elecciones guardadas en esta pestaña",
  otherVersion: "las elecciones guardadas en esta pestaña son de otra versión de LumenWipe",
  otherAccount: "las elecciones guardadas en esta pestaña son de otra cuenta",
  nothingSaved: "esta pestaña no tenía elecciones guardadas que restaurar",
};

const REVOKE_ES: Record<RevokeRefusal, string> = {
  revoke_expiry_missing:
    "Esta transacción nunca vence, así que podría enviarse mucho después de que la aprobaste.",
  revoke_expiry_too_far:
    "Esta transacción sigue siendo válida durante mucho más tiempo del que necesita una revocación.",
  revoke_transaction_source_mismatch:
    "El origen de esta transacción no es la cuenta para la que se revoca el permiso.",
  revoke_memo_present: "Esta transacción lleva un memo, algo que una revocación nunca necesita.",
  revoke_fee_above_cap:
    "La comisión de esta transacción es más alta de lo que una revocación debería necesitar.",
  revoke_operation_source_mismatch:
    "La operación no actúa como la cuenta para la que se revoca el permiso.",
  revoke_not_invocation: "Esta transacción no llama a ningún contrato.",
  revoke_token_mismatch: "Esta transacción no usa el contrato del token esperado.",
  revoke_function_not_approve: "Esta transacción no llama a approve, así que no es una revocación.",
  revoke_approve_args_mismatch:
    "Esta transacción no revoca el permiso del gastador esperado sobre este token.",
  revoke_auth_beyond_self: "Esta transacción autoriza más que la revocación de la propia cuenta.",
  revoke_auth_nested:
    "Esta transacción autoriza una llamada anidada, algo que una revocación simple nunca necesita.",
  revoke_address_unsupported:
    "Esta transacción hace referencia a un tipo de dirección que no se puede verificar.",
  revoke_foreign_account:
    "Esta transacción hace referencia a una cuenta distinta de aquella para la que se revoca el permiso.",
  revoke_foreign_contract:
    "Esta transacción hace referencia a un contrato que no es el token ni el gastador.",
};

const COSIGN_REFUSED_ES: Record<CosignRefusal, string> = {
  otherAccount: "Esta respuesta es para otra cuenta o red.",
  otherRound:
    "Esta respuesta es para otra transacción. Pídele a quien firma que firme la solicitud actual.",
  unknownKey:
    "Esta respuesta trae una firma que no es de ninguno de los signers (firmantes adicionales de la cuenta) de esta cuenta, así que no se usó nada de ella.",
  duplicate: "Esta respuesta repite una firma que ya se reunió, así que no se usó nada de ella.",
  tooMany: "Este paso no puede llevar tantas firmas.",
  impossible:
    "Estas firmas no se pueden combinar: como este paso exige la firma de la clave maestra, una de ellas quedaría sin usar, y la red lo rechaza. Vuelve a crear el paso y reúne firmas de personas cuyas claves alcancen el peso de firma con la clave maestra solo cuando firman todas. Si ningún grupo de claves de esta cuenta lo logra, la cuenta no se puede cerrar de esta forma.",
  signersChanged:
    "Los signers (firmantes adicionales de la cuenta) de esta cuenta cambiaron desde que se creó este paso. Vuelve a crear el paso.",
};

const COSIGN_UNAVAILABLE_ES: Record<CosignUnavailable, string> = {
  notPinned: "Este paso no se comprobó de una forma en la que otro dispositivo pueda confiar.",
  notNormalization:
    "Solo el paso que quita a los demás signers (firmantes adicionales de la cuenta) se puede firmar en otro dispositivo.",
  noMaster: "Primero firma este paso aquí con la clave maestra y después expórtalo.",
  expiring: "Este paso vence demasiado pronto para firmarse en otro dispositivo. Vuelve a crearlo.",
};

const STATION_REFUSED_ES: Record<StationRefusal, string> = {
  network: "Esta solicitud es para otra red.",
  account: "Esta solicitud es para otra cuenta.",
  sequence: "Esta transacción ya no se puede usar.",
  expiresSoon: "Esta solicitud vence demasiado pronto. Pide una nueva.",
  notYetValid: "Esta solicitud todavía no es válida. Pide una nueva.",
  notNormalization: "Este paso no se puede firmar en otro dispositivo.",
  closeBlocked:
    "Esta cuenta tiene un ajuste que impide para siempre cerrarla, así que este paso no se puede firmar aquí.",
  masterWeightZero:
    "La clave maestra de esta cuenta tiene peso 0. Quitar a los demás signers (firmantes adicionales de la cuenta) dejaría la cuenta sin ninguna clave que pueda actuar sobre ella, así que este paso no se puede firmar.",
  unreachable:
    "Los signers (firmantes adicionales de la cuenta) de esta cuenta no alcanzan el peso que necesita este paso, así que nunca se podrá completar. No firmes.",
  fingerprint: "Los caracteres no coinciden. No firmes. Compruébalos con quien inició el cierre.",
  notSigner:
    "Esta clave no es uno de los signers (firmantes adicionales de la cuenta) de la cuenta.",
  tooLittleTime: "Queda muy poco tiempo. Pide una nueva solicitud.",
  notApproved: "La transacción firmada no coincide con lo que aprobaste.",
  alreadySigned: "Esta solicitud ya trae firmas. Pide una nueva.",
};

const COSIGN_FILE_ES: Record<CosignArtifactErrorCode, string> = {
  too_large: "Este archivo es demasiado grande para ser un archivo de firma de LumenWipe.",
  not_json: "Este no es un archivo de firma de LumenWipe.",
  unknown_field: "Este archivo de firma tiene un campo que LumenWipe no acepta.",
  missing_field: "A este archivo de firma le falta un campo.",
  duplicate_field: "Este archivo de firma repite un campo.",
  wrong_type: "Este archivo de firma tiene un campo de un tipo incorrecto.",
  unknown_format: "Este no es un archivo de firma de LumenWipe.",
  unknown_version: "Este archivo de firma es de una versión que LumenWipe no admite.",
  unknown_direction: "Este archivo de firma no es ni una solicitud ni una respuesta.",
  wrong_direction: "Este es un archivo de firma del otro tipo. Comprueba qué archivo importaste.",
  unknown_network: "Este archivo de firma indica una red que LumenWipe no admite.",
  invalid_account: "Este archivo de firma no indica una cuenta de Stellar válida.",
  invalid_envelope: "Este archivo de firma no contiene una transacción legible.",
  fee_bump:
    "Este archivo de firma contiene una transacción fee bump (sobre que paga la comisión de otra transacción), que no se puede firmar entre varios.",
  request_signed: "Esta solicitud ya trae firmas. Pide una nueva.",
  response_unsigned: "Esta respuesta no trae ninguna firma.",
};

const unitEs = (count: number, one: string, other: string): string =>
  `${count} ${count === 1 ? one : other}`;

const es: ErrorCopy = {
  fallback: ({ context }) => FALLBACK_ES[context],
  declinedConnection:
    "Rechazaste la solicitud de conexión en tu billetera, así que no se conectó. Apruébala cuando quieras continuar.",
  declinedTransaction:
    "Rechazaste la solicitud en tu billetera. Esta transacción no se firmó ni se envió: apruébala cuando quieras continuar.",
  verificationFailed:
    "Esta transacción no coincide con lo que aprobaste, así que la transacción no se firmó ni se envió. Contacta a soporte si sigue pasando.",
  walletTimedOut:
    "Tu billetera no respondió a tiempo, así que esta transacción no se firmó ni se envió. Cierra la solicitud anterior en tu billetera antes de volver a intentarlo: una firma que des allí ahora no se usará. También puedes cambiar de billetera o de clave.",
  keptRoundDeclined:
    "Rechazaste la solicitud en tu billetera, así que esta transacción no se envió. Las firmas que ya se reunieron en ella se conservan: vuelve a firmar o conecta otro signer (firmante adicional de la cuenta) para continuar.",
  keptRoundTimedOut:
    "Tu billetera no respondió a tiempo, así que esta transacción no se envió. Las firmas que ya se reunieron en ella se conservan. Cierra la solicitud anterior en tu billetera antes de volver a firmar: una firma que des allí ahora no se usará.",
  mergeConfirmExpired:
    "La confirmación tardó demasiado y esta transacción estaba por vencer, así que LumenWipe se detuvo antes de pedir una firma. Pulsa Reintentar para crear una nueva.",
  relayBalanceChanged:
    "El saldo de tu cuenta cambió después de que se preparó esta transacción, así que no se envió. Pulsa Reintentar para crear una nueva con todo tu saldo.",
  pendingRoundExpired:
    "La transacción firmada en parte venció antes de alcanzar el peso de firma suficiente, así que no se envió. Reintenta para crear una transacción nueva: se le pedirá a cada signer (firmante adicional de la cuenta) que vuelva a firmarla.",
  signerReleased:
    "La firma se detuvo porque se quitó el firmante. Ingresa o conecta un firmante para continuar.",
  walletAccountMismatch: ({ reported, expected }) =>
    `Tu billetera firmó con otra cuenta (${reported}). Cambia tu billetera a ${expected}, o desconéctala y elige una billetera que tenga uno de los signers (firmantes adicionales de la cuenta) de esta cuenta.`,
  walletWrongNetwork: ({ network }) =>
    `Tu billetera firmó para una red distinta de la de esta página. Cambia tu billetera a ${network} y vuelve a intentarlo.`,
  walletWrongNetworkUnknown:
    "Tu billetera firmó para una red distinta de la de esta página. Cambia tu billetera a la red de esta página y vuelve a intentarlo.",
  walletNetworkChanged: ({ network }) =>
    `Tu billetera ahora está en una red distinta de la de esta página, así que no se le pidió firmar. Cámbiala a ${network} y reintenta.`,
  walletNetworkUnconfirmed: ({ network }) =>
    `Hay que volver a confirmar la red de tu billetera, así que no se le pidió firmar. Confirma que está en ${network} y reintenta.`,
  walletSessionChanged:
    "La sesión de tu billetera cambió antes de esta firma, así que no se le pidió firmar. Vuelve a conectar tu billetera y reintenta.",
  clockHint: "Si sigue pasando, comprueba que el reloj de tu dispositivo esté bien configurado.",
  walletUnsupported:
    "Tu billetera no puede firmar esta transacción. Cambia a otra billetera o a tu clave secreta y vuelve a intentarlo.",
  ledgerHashSigningOff:
    "Activa Blind signing en los ajustes de la app Stellar de tu Ledger y vuelve a intentarlo. Esta transacción no se firmó.",
  ledgerOpenApp: "Abre la app Stellar en tu Ledger y vuelve a intentarlo.",
  ledgerLocked: "Desbloquea tu Ledger, abre la app Stellar y vuelve a intentarlo.",
  ledgerNoWebUsb:
    "Este navegador no puede comunicarse con un Ledger por USB. Usa Chrome o Edge en una computadora y vuelve a intentarlo.",
  ledgerBusy:
    "Tu Ledger sigue ocupado con una solicitud anterior. Termínala o recházala en el dispositivo y vuelve a intentarlo.",
  ledgerInUse:
    "Otra app u otra pestaña está usando tu Ledger. Cierra Ledger Live o la otra pestaña y vuelve a intentarlo.",
  ledgerDisconnected:
    "Tu Ledger se desconectó. Conéctalo, abre la app Stellar y vuelve a intentarlo.",
  ledgerNotChosen:
    "No elegiste ningún Ledger en la ventana de dispositivos del navegador. Conecta tu Ledger, abre la app Stellar y vuelve a intentarlo.",
  ledgerAccountNotLoaded:
    "Esta cuenta no está cargada desde tu Ledger en este navegador. Desconéctalo, vuelve a conectar tu Ledger, elige la cuenta y vuelve a intentarlo.",
  ledgerWrongKey:
    "Tu Ledger firmó con una clave distinta de la de esta cuenta, así que no se usó nada. Comprueba que este sea el dispositivo, y la frase de contraseña, que tienen esta cuenta, y vuelve a intentarlo.",
  ledgerHashNext:
    "Tu Ledger no pudo mostrar esta transacción completa, así que no se firmó. Vuelve a intentarlo para firmarla por su hash: antes de aprobar, comprueba que el hash del dispositivo empiece y termine con los caracteres que se muestran aquí. Blind signing tiene que estar activado en los ajustes de la app Stellar.",
  ledgerCannotShow:
    "Tu Ledger no pudo mostrar esta transacción, así que no se firmó. Actualiza la app Stellar del dispositivo con Ledger Live, o firma con otra billetera o con tu clave secreta.",
  walletProblem:
    "Tu billetera tuvo un problema y no firmó. Ábrela, comprueba que esté desbloqueada y vuelve a intentarlo.",
  walletIncomplete:
    "Tu billetera no pudo completar la solicitud y no firmó. Ábrela y vuelve a intentarlo.",
  walletLocked: "Tu billetera está bloqueada. Desbloquéala y vuelve a intentarlo.",
  walletNotFound:
    "No encontramos tu billetera. Asegúrate de que la extensión esté instalada y conectada, y vuelve a intentarlo.",
  walletSlow: "Tu billetera no respondió a tiempo. Ábrela y vuelve a intentarlo.",
  walletOtherNetwork:
    "Tu billetera está conectada en la otra red. Desconéctala y vuelve a conectarla aquí.",
  notAuthorized: "El servicio no pudo autorizar esta solicitud. Vuelve a intentarlo en breve.",
  notFoundOnNetwork: "No encontramos eso en esta red. Revisa la dirección y la red seleccionada.",
  tooManyRequests: "Hay demasiadas solicitudes en este momento.",
  dailyLimitReached: "Se alcanzó el límite diario de estas solicitudes.",
  unavailable: "El servicio no está disponible por ahora. Vuelve a intentarlo en un momento.",
  providerBusy:
    "El servicio con el que LumenWipe lee la red de Stellar está ocupado o no responde en este momento. No es un problema de tu conexión.",
  refreshBusy:
    "No se pudo volver a comprobar el plan porque el servicio con el que LumenWipe lee la red de Stellar está ocupado o no responde, así que la firma no empezó. No es un problema de tu conexión.",
  refreshLimited: "No se pudo volver a comprobar el plan, así que la firma no empezó.",
  retryMoment: "Vuelve a intentarlo en un momento.",
  retrySeconds: ({ count }) =>
    `Vuelve a intentarlo en unos ${unitEs(count, "segundo", "segundos")}.`,
  retryMinutes: ({ count }) => `Vuelve a intentarlo en unos ${unitEs(count, "minuto", "minutos")}.`,
  retryHours: ({ count }) => `Vuelve a intentarlo en unas ${unitEs(count, "hora", "horas")}.`,
  autoRetryNow: "LumenWipe volverá a intentarlo por su cuenta ahora.",
  autoRetryIn: ({ count }) =>
    `LumenWipe volverá a intentarlo por su cuenta en unos ${unitEs(count, "segundo", "segundos")}.`,
  unreachable: "No pudimos conectar con el servicio. Revisa tu conexión y vuelve a intentarlo.",
  unconfirmed:
    "Esta transacción todavía no está confirmada, y puede que ya esté cerrada tu cuenta. Vuelve a comprobarla antes de hacer cualquier otra cosa.",
  stillUnconfirmed:
    "Todavía no está confirmada. La red aún no tiene respuesta para esta transacción, así que vuelve a comprobarla en un momento.",
  closeFinished:
    "El cierre está terminado: el merge (fusión que cierra la cuenta y envía su saldo) que firmaste está confirmado en la red.",
  reviewRestored:
    "La página se recargó, así que el plan se está creando de nuevo a partir de tu cuenta tal como está ahora. Tus elecciones para esta cuenta se conservaron en esta pestaña: revísalas y continúa a la revisión.",
  choicesRestored:
    "Tus elecciones anteriores para esta cuenta se conservaron en esta pestaña. Revísalas antes de continuar.",
  reviewReset: ({ reason }) =>
    `Tu revisión se reinició porque la página se recargó: ${RESET_REASON_ES[reason]}. Vuelve a hacer tus elecciones y continúa a la revisión.`,
  choicesReset: ({ reason }) =>
    `Tus elecciones se reiniciaron porque ${RESET_REASON_ES[reason]}. Vuelve a hacerlas antes de continuar.`,
  closeChoicesRestored:
    "Tus respuestas del cierre que empezaste se conservaron en este navegador. Revísalas antes de continuar. Las confirmaciones nunca se conservan: vuelve a confirmar el destino, y abajo se vuelve a preguntar por cualquier otra confirmación que necesite el cierre.",
  confirmationsAskedAgain:
    "Las confirmaciones que entregan valor no se conservan al recargar: abajo se vuelve a preguntar por cualquier comprobación de una posición DeFi y por cualquier posición que se deje atrás.",
  changedAssets: ({ assets }) =>
    `Estos activos cambiaron desde que elegiste qué hacer con ellos, así que necesitan una respuesta de nuevo: ${assets.join(", ")}.`,
  goneRecordCleared:
    "Esta cuenta ya no existe en la red, así que se borró el registro que este navegador guardaba de un cierre de ella. Busca la cuenta en un explorador para ver qué le pasó.",
  closeInterrupted:
    "Este cierre se interrumpió porque se empezó otra cuenta en esta pestaña, así que no se envió nada más para él.",
  hashNotKept:
    "Este navegador no pudo guardar los datos necesarios para comprobar esta transacción si se pierde la página, así que se retuvo. Permite que este sitio guarde datos y vuelve a intentarlo.",
  signedNotApproved: "La transacción firmada no coincide con lo que aprobaste.",
  noNewSignature:
    "Este signer (firmante adicional de la cuenta) no agregó una firma nueva. Si ya firmaste con esta clave, conecta otro signer.",
  outcomeHeld:
    "Esta cuenta tiene una transacción cuyo resultado se desconoce, y una revocación usaría el mismo número de secuencia, así que no se ha firmado ni enviado nada. Abre la página de cierre en esta red y elige Volver a comprobar primero.",
  confirmHeld:
    "Esta cuenta tiene una transacción cuyo resultado se desconoce, así que este plan no se inició. Abre la página de inicio en esta red y elige Volver a comprobar primero.",
  confirmUnchecked:
    "No se pudo comprobar el estado guardado de este cierre, así que este plan no se inició. Vuelve a intentarlo.",
  confirmNotSaved:
    "Este cierre ya no es el que está abierto en esta pestaña, así que no se guardó y esta confirmación no inició nada. Vuelve a revisar el plan antes de continuar.",
  confirmSaveFailed:
    "Este navegador no pudo guardar el cierre, así que esta confirmación no inició nada. Un cierre necesita el almacenamiento de este navegador para seguir cualquier transacción cuyo resultado todavía no se conoce. Permite que este sitio guarde datos y vuelve a intentarlo.",
  planRefreshFailed:
    "No se pudo volver a comprobar el plan en este momento, así que la firma no empezó. Revisa tu conexión y vuelve a intentarlo.",
  planRefreshUnusable:
    "No se pudo volver a comprobar el plan en este momento, así que la firma no empezó. Vuelve a intentarlo en un momento.",
  planNeedsAnswers:
    "Algo de la cuenta cambió y necesita una respuesta antes de que este cierre pueda seguir. Vuelve atrás para decidir qué pasa con ello.",
  planReviewLeft:
    "La revisión cambió mientras se comprobaba el plan, así que la firma no empezó. Vuelve a revisar el plan antes de continuar.",
  planFloorMissing:
    "Un intercambio de este plan no tiene registrado un monto mínimo, así que no se puede comprobar lo que entrega. Vuelve atrás para elegir de nuevo qué pasa con ese activo.",
  planFeesUnreadable:
    "No se pudieron leer las comisiones de red del plan, así que la firma no empezó. Vuelve a intentarlo en un momento.",
  planNotComparable:
    "No se pudo comparar este plan con el que revisaste. Vuelve atrás para decidir y revísalo de nuevo.",
  planHoldingsChanged:
    "Lo que tiene la cuenta cambió desde que se preparó este plan, así que hay que volver a hacer sus elecciones. Vuelve atrás para decidir qué pasa con cada elemento.",
  progressNotSaved:
    "Este navegador no pudo guardar el avance de este cierre. La firma continúa, pero si se pierde esta página, la página de inicio podría no mostrar hasta dónde llegó el cierre.",
  noMergeConfirmed:
    "El servicio informó que este cierre terminó, pero ninguna transacción confirmada hizo el merge (fusión que cierra la cuenta y envía su saldo) de esta cuenta, así que no está cerrada. Busca la cuenta en un explorador y vuelve a intentarlo.",
  checkFailed:
    "Esa transacción falló en la red. Revisa tu cuenta en un explorador y luego reanuda el cierre.",
  preimageExposed:
    "Esa transacción llevaba tu preimagen, así que trátala como pública: cualquiera que la haya leído tiene el peso de ese signer (firmante adicional de la cuenta) hasta que se quite. No des por hecho que esto es inofensivo. Lo siguiente que debes hacer es quitar ese signer.",
  refused: ({ retrySafe }) =>
    `Sus operaciones no surtieron efecto${retrySafe ? ", así que es seguro reintentar." : "."}`,
  accountGone:
    "Esta cuenta ya no está en la red, y este cierre no pudo confirmar que fue él quien la eliminó. Busca la cuenta en un explorador para ver qué pasó.",
  defiConfirmationNeeded:
    "Reintentar no resolverá esto. Para continuar, sal de esta página, vuelve a analizar la cuenta y confirma para qué son sus trustlines (líneas de confianza con un emisor de activos).",
  lastUnconfirmed: ({ retrySafe }) =>
    `No se pudo confirmar la última transacción, así que compruébala en el explorador${retrySafe ? "; reintentar también es seguro, porque LumenWipe vuelve a leer tu cuenta primero y nunca envía dos veces una transacción confirmada." : "."}`,
  confirmedSoFar: ({ confirmed, total, closed }) =>
    closed
      ? `Ya hay ${confirmed} de ${total} pasos del plan confirmados, así que la cuenta está cerrada.`
      : `Ya hay ${confirmed} de ${total} pasos del plan confirmados, así que tu cuenta está cerrada en parte y sigue abierta.`,
  noNewSent: "No se envió ninguna transacción nueva.",
  safeToRetry: "Es seguro reintentar.",
  closeNotConverged: ({ rounds, bound }) =>
    `El cierre necesitó más pasos de lo esperado (${rounds} de un máximo de ${bound}). Revisa tu cuenta y vuelve a intentarlo: el cierre continúa donde se detuvo.`,
  closeEmptyBatch:
    "El cierre se detuvo porque el servicio informó más pasos pero no tenía nada para firmar. Revisa tu cuenta y vuelve a intentarlo: el cierre continúa donde se detuvo.",
  closeOutcomeUnknown:
    "Esta transacción todavía no está confirmada. Puede que ya esté cerrada tu cuenta, así que vuelve a comprobarla antes de hacer cualquier otra cosa.",
  revokeRefused: ({ code }) => REVOKE_ES[code],
  revokeOperationCount: ({ count }) =>
    `Esta transacción tiene ${count} operaciones; una revocación tiene exactamente una.`,
  preimageKeepsSigner:
    "Esta transacción no se firmó ni se envió. Esta preimagen no se puede usar en este paso: el paso no quita su signer (firmante adicional de la cuenta), así que la preimagen seguiría siendo válida en la cuenta una vez publicada. Este paso necesita otro signer.",
  thresholdsNotReset:
    "No se envió nada y tus fondos siguen donde están. Este paso quita signers (firmantes adicionales de la cuenta) sin restablecer los umbrales de la cuenta, así que después la clave maestra sola no podría actuar sobre la cuenta.",
  masterMustSign:
    "No se envió nada y tus fondos siguen donde están. Este paso tiene que incluir la clave maestra de la cuenta, porque los demás signers (firmantes adicionales de la cuenta) se quitan antes del merge (fusión que cierra la cuenta y envía su saldo).",
  preAuthInvalid: "Esto no parece una transacción válida. Pega el XDR exacto que preautorizaste.",
  preAuthFeeBump:
    "Aquí no se puede usar una transacción fee bump (sobre que paga la comisión de otra transacción): pega la transacción interna que preautorizaste.",
  preAuthHashMismatch:
    "El hash de esta transacción no coincide con la clave del signer (firmante adicional de la cuenta) de transacción preautorizada. Comprueba que pegaste la transacción exacta que preautorizaste para este cierre.",
  preimageNotHex:
    "Ingresa la preimagen en hexadecimal (0-9, a-f), con un número par de caracteres.",
  preimageTooLong: "La preimagen es demasiado larga: debe tener como máximo 64 bytes.",
  preimageMismatch:
    "El hash de esta preimagen no coincide con la clave del signer (firmante adicional de la cuenta). Revisa lo que ingresaste.",
  cosignedMismatch: "La transacción con la firma conjunta no coincide con lo que aprobaste.",
  relayNoSignature: "La cuenta intermedia no agregó su firma.",
  sponsorNoFeeBump:
    "El patrocinador no devolvió una transacción fee bump (sobre que paga la comisión de otra transacción).",
  sponsoredMismatch: "La transacción patrocinada no coincide con lo que aprobaste.",
  sponsorDroppedSignature: "El patrocinador quitó una firma que ya estaba en esta transacción.",
  sponsorNoSignature: "El patrocinador no agregó su firma.",
  noTimeLimit: "Esta transacción no tiene límite de tiempo, así que no se envió. Nada cambió.",
  mayBeOnNetwork: ({ hash }) =>
    `Puede que ya esté en la red esta transacción. Busca ${hash} en un explorador antes de volver a intentarlo.`,
  stepStillRunning:
    "Otro paso de este cierre sigue en curso. Espera a que termine y vuelve a intentarlo.",
  sponsorFeeFailed: "No se pudo obtener una comisión patrocinada para esta transacción.",
  sponsorNoTransaction: "El servicio de patrocinio no devolvió ninguna transacción.",
  submitFailed: "No se pudo enviar la transacción.",
  submitUnconfirmed:
    "La transacción se envió pero no pudimos confirmarla. Revisa tu cuenta antes de volver a intentarlo.",
  networkConnectFailed: "No se pudo conectar con la red de Stellar. Vuelve a intentarlo.",
  walletKitLoadFailed:
    "No se pudo cargar la conexión con la billetera. Revisa tu conexión y vuelve a intentarlo.",
  pollarLoadFailed:
    "No se pudo cargar el inicio de sesión con Google, GitHub y correo. Revisa tu conexión y vuelve a intentarlo.",
  ownerWalletNeeded: "Primero conecta la billetera dueña de esta cuenta.",
  ownerKeyMismatch: "Esa clave secreta no coincide con la cuenta a la que pertenece este permiso.",
  noTransactionToSign: "El servidor no devolvió ninguna transacción para firmar.",
  signerAddedNothing: "El firmante no agregó ninguna firma.",
  allowancesReadFailed: "No se pudieron leer los permisos de esta cuenta.",
  allowancesAddressInvalid: "Ingresa una dirección válida de cuenta de Stellar (G...).",
  allowancesOffline: "No se pudieron leer los permisos. Revisa tu conexión y vuelve a intentarlo.",
  cosignRefused: ({ reason }) => COSIGN_REFUSED_ES[reason],
  cosignUnavailable: ({ reason }) => COSIGN_UNAVAILABLE_ES[reason],
  stationRefused: ({ reason }) => STATION_REFUSED_ES[reason],
  cosignFile: ({ code }) => COSIGN_FILE_ES[code],
};

/** The plain-language errors, worded in the reader's language when they are shown. */
export const ERRORS: Record<Locale, ErrorCopy> = { en, es };
