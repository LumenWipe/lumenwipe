import { message } from "./define";

/** What an integrity check found wrong with a transaction before it was offered for signing,
 *  written to sit inside the sentence that refuses it. */
export const CHECK_MESSAGES = {
  "check.notThisAccount": message(
    () => "the transaction is not this account's",
    () => "la transacción no es de esta cuenta"
  ),
  "check.notNextTransaction": message(
    () => "the transaction is not this account's next transaction",
    () => "la transacción no es la siguiente de esta cuenta"
  ),
  "check.swapMemo": message(
    () => "the swap carries a memo",
    () => "el swap lleva un memo"
  ),
  "check.swapFee": message(
    () => "the fee exceeds what a swap can need",
    () => "la comisión supera lo que un swap puede necesitar"
  ),
  "check.swapExpiry": message(
    () => "the swap never expires, or expires before it can be signed",
    () => "el swap nunca vence, o vence antes de que se pueda firmar"
  ),
  "check.swapNeverExpires": message(
    () => "the swap never expires",
    () => "el swap nunca vence"
  ),
  "check.expiresBeforeSigning": message(
    () => "the transaction expires before it can be signed",
    () => "la transacción vence antes de que se pueda firmar"
  ),
  "check.swapTooLong": message(
    () => "the swap stays valid for longer than a close transaction may",
    () => "el swap sigue siendo válido por más tiempo del que puede una transacción de cierre"
  ),
  "check.operationCount": message(
    ({ found }: { found: number }) => `expected one operation, found ${found}`,
    ({ found }) => `se esperaba una sola operación y hay ${found}`
  ),
  "check.operationSource": message(
    () => "the operation acts for another account",
    () => "la operación actúa en nombre de otra cuenta"
  ),
  "check.notInvocation": message(
    () => "the operation is not a contract invocation",
    () => "la operación no es una invocación de contrato"
  ),
  "check.notContractCall": message(
    () => "the invocation is not a contract call",
    () => "la invocación no es una llamada a un contrato"
  ),
  "check.xbullRouter": message(
    ({ contract }: { contract: string }) =>
      `the swap is not a call on xBull's registered router (${contract})`,
    ({ contract }) => `el swap no es una llamada al router registrado de xBull (${contract})`
  ),
  "check.xoxnoRouter": message(
    ({ contract }: { contract: string }) =>
      `the swap is not a call on XOXNO's registered aggregator (${contract})`,
    ({ contract }) => `el swap no es una llamada al agregador registrado de XOXNO (${contract})`
  ),
  "check.executeStrategyArgs": message(
    ({ found }: { found: number }) => `execute_strategy takes 3 arguments, found ${found}`,
    ({ found }) => `execute_strategy recibe 3 argumentos y hay ${found}`
  ),
  "check.routeUnreadable": message(
    () => "the route could not be read as a plain swap",
    () => "la ruta no se pudo leer como un swap simple"
  ),
  "check.soroswapContract": message(
    ({ contract }: { contract: string }) =>
      `the swap is not a call on Soroswap's aggregator or router (${contract})`,
    ({ contract }) =>
      `el swap no es una llamada al agregador ni al router de Soroswap (${contract})`
  ),
  "check.wrongFunction": message(
    ({ called, expected }: { called: string; expected: string }) =>
      `the call is ${called}, not ${expected}`,
    ({ called, expected }) => `la llamada es ${called}, no ${expected}`
  ),
  "check.strictSendArgs": message(
    ({ found }: { found: number }) => `strict_send takes 6 arguments, found ${found}`,
    ({ found }) => `strict_send recibe 6 argumentos y hay ${found}`
  ),
  "check.routerArgs": message(
    ({ found }: { found: number }) => `the router swap takes 5 arguments, found ${found}`,
    ({ found }) => `el swap del router recibe 5 argumentos y hay ${found}`
  ),
  "check.aggregatorArgs": message(
    ({ found }: { found: number }) => `the aggregator swap takes 7 arguments, found ${found}`,
    ({ found }) => `el swap del agregador recibe 7 argumentos y hay ${found}`
  ),
  "check.transferArgs": message(
    ({ found }: { found: number }) => `transfer takes three arguments, found ${found}`,
    ({ found }) => `transfer recibe tres argumentos y hay ${found}`
  ),
  "check.notSpendingAccount": message(
    () => "the swap does not spend this account's balance",
    () => "el swap no gasta el saldo de esta cuenta"
  ),
  "check.notPayingAccount": message(
    () => "the swap does not pay this account",
    () => "el swap no le paga a esta cuenta"
  ),
  "check.amountNotLive": message(
    () => "amount is not the live balance",
    () => "amount no es el saldo actual"
  ),
  "check.amountInNotLive": message(
    () => "amount_in is not the live balance",
    () => "amount_in no es el saldo actual"
  ),
  "check.minToGet": message(
    () => "min_to_get is below your floor",
    () => "min_to_get está por debajo de tu mínimo"
  ),
  "check.amountOutMin": message(
    () => "amount_out_min is below your floor",
    () => "amount_out_min está por debajo de tu mínimo"
  ),
  "check.minOut": message(
    () => "min_out is below your floor",
    () => "min_out está por debajo de tu mínimo"
  ),
  "check.referralFee": message(
    () => "the swap would pay a referral fee to an address you never agreed to",
    () => "el swap pagaría una comisión de referido a una dirección que nunca aceptaste"
  ),
  "check.pathNotList": message(
    () => "path is not a list",
    () => "path no es una lista"
  ),
  "check.routesNotList": message(
    () => "routes is not a list",
    () => "routes no es una lista"
  ),
  "check.resolvedRoute": message(
    () => "the resolved route does not match this transaction's path",
    () => "la ruta resuelta no coincide con el path de esta transacción"
  ),
  "check.routeEnds": message(
    () => "the route does not go from this token to XLM",
    () => "la ruta no va de este token a XLM"
  ),
  "check.routeNotToken": message(
    () => "the route names something that is not a token contract",
    () => "la ruta nombra algo que no es un contrato de token"
  ),
  "check.deadline": message(
    () => "the deadline leaves no time to sign",
    () => "el deadline no deja tiempo para firmar"
  ),
  "check.tokenIn": message(
    () => "token_in is not this token",
    () => "token_in no es este token"
  ),
  "check.tokenOut": message(
    () => "token_out is not XLM",
    () => "token_out no es XLM"
  ),
  "check.feePartner": message(
    () => "the swap names a fee partner",
    () => "el swap nombra un socio que cobra comisión"
  ),
  "check.noSwapAuth": message(
    () => "the build produced no authorization for the swap",
    () => "el armado no produjo ninguna autorización para el swap"
  ),
  "check.foreignCredentials": message(
    () => "an authorization entry carries credentials other than the account's own",
    () => "una entrada de autorización lleva credenciales que no son las de la cuenta"
  ),
  "check.authNotContractCall": message(
    () => "an authorization entry is not a plain contract call",
    () => "una entrada de autorización no es una llamada simple a un contrato"
  ),
  "check.authOtherThanSwap": message(
    () => "an authorization entry authorizes a call other than this swap",
    () => "una entrada de autorización autoriza una llamada distinta de este swap"
  ),
  "check.tokenLeaves": message(
    () => "the signature would let more of the token leave than the swap spends",
    () => "la firma dejaría salir más del token de lo que gasta el swap"
  ),
  "check.authTooDeep": message(
    () => "the authorization tree nests deeper than a swap",
    () => "el árbol de autorización tiene más niveles que los de un swap"
  ),
  "check.authNotCall": message(
    () => "the signature would authorize something other than a contract call",
    () => "la firma autorizaría algo que no es una llamada a un contrato"
  ),
  "check.authUnneededContract": message(
    ({ contract }: { contract: string }) =>
      `the signature would authorize a call on ${contract}, which no swap needs`,
    ({ contract }) => `la firma autorizaría una llamada a ${contract}, que ningún swap necesita`
  ),
  "check.authNotSwap": message(
    ({ fn, contract }: { fn: string; contract: string }) =>
      `the signature would authorize ${fn} on ${contract}, which is not a swap`,
    ({ fn, contract }) => `la firma autorizaría ${fn} en ${contract}, que no es un swap`
  ),
  "check.authOnToken": message(
    ({ fn }: { fn: string }) => `the signature would authorize ${fn} on the token`,
    ({ fn }) => `la firma autorizaría ${fn} en el token`
  ),
  "check.transferThreeArgs": message(
    () => "a token transfer takes three arguments",
    () => "una transferencia de token recibe tres argumentos"
  ),
  "check.transferFromOther": message(
    () => "a token transfer would spend a balance other than this account's",
    () => "una transferencia de token gastaría un saldo que no es el de esta cuenta"
  ),
  "check.transferToAccountNotRouter": message(
    () => "a token transfer would pay a Stellar account, not the router",
    () => "una transferencia de token le pagaría a una cuenta de Stellar, no al router"
  ),
  "check.transferNotToRouter": message(
    () => "a token transfer would pay an address other than the router",
    () => "una transferencia de token le pagaría a una dirección que no es el router"
  ),
  "check.transferToAccountNotPool": message(
    () => "a token transfer would pay a Stellar account, not a pool",
    () => "una transferencia de token le pagaría a una cuenta de Stellar, no a un pool"
  ),
  "check.transferNoAmount": message(
    () => "a token transfer has no readable amount",
    () => "una transferencia de token no tiene un monto legible"
  ),
  "check.pathHops": message(
    ({ hops, max }: { hops: number; max: number }) =>
      `xBull's path has ${hops} hops, more than the ${max} it may resolve`,
    ({ hops, max }) => `el path de xBull tiene ${hops} saltos, más de los ${max} que puede resolver`
  ),
  "check.pathDisconnected": message(
    ({ hop, previous }: { hop: number; previous: number }) =>
      `xBull's path is disconnected: hop ${hop} does not continue from hop ${previous}`,
    ({ hop, previous }) =>
      `el path de xBull está cortado: el salto ${hop} no sigue desde el salto ${previous}`
  ),
  "check.assetMapMissing": message(
    ({ index }: { index: number }) => `xBull's asset map has no entry for index ${index}`,
    ({ index }) => `el mapa de activos de xBull no tiene una entrada para el índice ${index}`
  ),
  "check.assetMapNotData": message(
    ({ index }: { index: number }) =>
      `xBull's asset map entry for index ${index} is not contract data`,
    ({ index }) =>
      `la entrada del mapa de activos de xBull para el índice ${index} no son datos de contrato`
  ),
  "check.notPlain": message(
    () => "not a plain transaction",
    () => "no es una transacción simple"
  ),
  "check.preconditions": message(
    () => "the swap carries preconditions beyond a time bound",
    () => "el swap lleva precondiciones además de un límite de tiempo"
  ),
  "check.notValidYet": message(
    () => "the swap is not valid yet",
    () => "el swap todavía no es válido"
  ),
  "check.liveCode": message(
    () => "the contract behind the swap is not the code the registry verified",
    () => "el contrato detrás del swap no es el código que verificó el registro"
  ),
  "check.namesOtherAccount": message(
    () => "the swap names an account other than the one being closed",
    () => "el swap nombra una cuenta distinta de la que se está cerrando"
  ),
  "check.unverifiableAddress": message(
    () => "the swap names an address form that cannot be verified",
    () => "el swap nombra un tipo de dirección que no se puede verificar"
  ),
  "check.otherContract": message(
    () => "the call targets a different contract",
    () => "la llamada apunta a otro contrato"
  ),
  "check.notTransfer": message(
    () => "the call is not transfer",
    () => "la llamada no es transfer"
  ),
  "check.fromNotAccount": message(
    () => "from is not the account",
    () => "el argumento from no es la cuenta"
  ),
  "check.toNotDestination": message(
    () => "to is not the destination",
    () => "el argumento to no es el destino"
  ),
  "check.amountNotBalance": message(
    () => "the amount is not the live balance",
    () => "el monto no es el saldo actual"
  ),
  "check.noTransferAuth": message(
    () => "the simulation produced no authorization for the transfer",
    () => "la simulación no produjo ninguna autorización para la transferencia"
  ),
  "check.nestedCall": message(
    () => "the token asks the account to authorize a nested call",
    () => "el token le pide a la cuenta que autorice una llamada anidada"
  ),
  "check.authOtherThanTransfer": message(
    () => "an authorization entry authorizes a call other than this transfer",
    () => "una entrada de autorización autoriza una llamada distinta de esta transferencia"
  ),
  "check.transferDifferentArgs": message(
    () => "an authorization entry authorizes a transfer with different arguments",
    () => "una entrada de autorización autoriza una transferencia con otros argumentos"
  ),
  "check.transferFee": message(
    () => "the fee exceeds what a token transfer can need",
    () => "la comisión supera lo que una transferencia de token puede necesitar"
  ),
};
