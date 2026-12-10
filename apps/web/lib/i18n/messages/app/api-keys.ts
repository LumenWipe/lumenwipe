import type { Locale } from "@/lib/i18n/locale";

/** The scope a key is limited to. */
export type KeyScope = "all" | "mainnet" | "testnet";

/** Why the create form refused a key, shown next to the field it is about. */
export type CreateKeyProblem = "label" | "networks" | "limit";

/** Why a wallet's sign-in could not be checked. */
export type SignInProblem = "signer_mismatch" | "bad_signature" | "contract_account";

/** Why a contract account could not sign in by hand. */
export type ContractSignInProblem = "address" | "unavailable" | "mismatch" | "other";

/** Why an email sign-in did not finish. None says whether an account exists for the address. */
export type EmailSignInProblem = "send" | "invalid" | "expired" | "verify" | "other";

/** What the page announces to a screen reader when the session changes. */
export type SessionAnnouncement = "signedIn" | "signedOut" | "sessionEnded";

const en = {
  page: {
    eyebrow: "Developers",
    title: "API keys",
    introLead:
      "Sign in with a Stellar wallet, create a key, and start calling the LumenWipe API or SDK right away. Your key is shown once when you create it, so store it somewhere safe. New here? Start with the",
    introOr: "or the",
    end: ".",
    quickstart: "SDK quickstart",
    apiReference: "API reference",
    sdkOverview: "SDK overview",
  },
  panel: {
    announce: {
      signedIn: "Signed in.",
      signedOut: "You signed out.",
      sessionEnded: "Your session ended. Sign in again to manage your keys.",
    } satisfies Record<SessionAnnouncement, string>,
    wallets: (names: readonly string[]): string =>
      `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`,
    signIn: {
      signer_mismatch:
        "Your wallet signed with a different account than the one it connected. Switch to that account in the wallet and try again.",
      bad_signature: "We could not verify your wallet's signature. Please try again.",
      contract_account:
        "This is a contract account. Sign in with a contract account (C...) below instead.",
    } satisfies Record<SignInProblem, string>,
    unavailableTitle: "Key management is not available right now",
    unavailableLead:
      "Sign-in and key management are switched off on this server, so no key can be created here at the moment. Try again in a few minutes. Meanwhile, read how authentication works in the",
    unavailableOr: "or start with the",
    revealed: "Copy your key now. You will not be able to see it again.",
    apiKey: "API key",
    saved: "I have saved it",
    restoring: "Checking for an existing session",
    signInTitle: "Sign in to manage your keys",
    signInBody:
      "Your wallet signs a one-time message to prove it owns the address. It is not a transaction: it moves no funds and costs no fee.",
    waiting: "Waiting for your wallet...",
    signInWallet: "Sign in with a Stellar wallet",
    unsupportedTitle: (wallet: string): string => `${wallet} cannot sign in here`,
    unsupported: (wallet: string, wallets: string, accounts: boolean): string =>
      `Signing in needs a signed message, and ${wallet} cannot sign one. Choose ${wallets} instead, or WalletConnect with a phone wallet that signs messages.${accounts ? " You can also continue with Google, GitHub or email below." : ""}`,
    contractTitle: "Sign the contract account's challenge by hand",
    contract: (wallets: string, accounts: boolean): string =>
      `This account is a contract account (its address starts with C, as passkey smart wallets do), and the wallet could not sign its sign-in here. Get the challenge below, sign it with what controls the account, and paste it back. You can also sign in with a regular account (its address starts with G) from ${wallets}${accounts ? ", or continue with Google, GitHub or email" : ""}. The key it owns works for every account you analyze or close, not only its own.`,
    contractSummary: "Sign in with a contract account (C...)",
    contractBody:
      "A smart wallet signs in with its own authorization logic: LumenWipe checks the signature by simulating the account's check on the network, so whoever that logic accepts can manage the keys the account owns.",
    noAccounts: (wallets: string): string =>
      `Google, GitHub and email sign-in are not set up here. Sign in with a Stellar wallet above instead: ${wallets} can sign the sign-in message.`,
    verifying: "Verifying your account",
    signedInAs: (address: string): string => `Signed in as ${address}`,
    sessionEnds: "Session ends at",
    signOut: "Sign out",
    loading: "Loading your keys",
    keys: "Your keys",
    usage: (today: number, month: number): string =>
      `${today} requests today · ${month} in the last 30 days`,
    noKeys: "You have no active keys yet.",
    lastUsedNote: "Last used is updated within a minute of a request.",
    retired: (count: number): string => `${count} revoked or rotated`,
  },
  how: {
    title: "How keys work",
    limit: (keys: number): string =>
      `A wallet can hold up to ${keys} active keys. Revoke one to create another.`,
    session: (minutes: number): string =>
      `Signing in lasts ${minutes} minutes, then you sign in again. It only manages keys; it is not an API key.`,
    contract:
      "A contract account (C..., such as a passkey smart wallet) can own keys too. It signs a one-time authorization instead of a message, and its own code decides who may sign: anyone that code accepts can manage the account's keys.",
    rate: (requests: number, seconds: number): string =>
      `Each key has its own rate limit: ${requests} requests per ${seconds} seconds by default.`,
    shownOnce:
      "A new key is shown once. Keep it on your server and call the API from your backend, never from a browser app.",
    nextLead: "Next: follow the",
    nextOr: ", or read the",
    nextAnd: "and the",
  },
  form: {
    title: "Create a key",
    label: "Label (optional)",
    labelHelper: (max: number): string =>
      `Up to ${max} characters, so you can tell your keys apart.`,
    atLimit: (max: number): string => `The label is at the ${max}-character limit.`,
    overLimit: (max: number): string => `The label is over the ${max}-character limit.`,
    networks: "Networks",
    scopes: {
      all: "All networks",
      mainnet: "Mainnet only",
      testnet: "Testnet only",
    } satisfies Record<KeyScope, string>,
    scopeHint:
      "Scope is fixed when the key is created; rotating the key keeps it. A key limited to one network is refused on routes that take no network.",
    problems: {
      label: (max: number): string => `Use up to ${max} printable characters.`,
      networks: (): string => "Choose all networks, mainnet only or testnet only.",
      limit: (max: number): string =>
        `You already have ${max} active keys. Revoke one to create another.`,
    } satisfies Record<CreateKeyProblem, (max: number) => string>,
    full: (max: number): string =>
      `You have ${max} active keys, the most a wallet can hold. Revoke or rotate one under Manage to create another.`,
    create: "Create key",
  },
  row: {
    untitled: "Untitled key",
    usageUnavailable: "Usage unavailable",
    manageLabel: (name: string, created: string, id: string): string =>
      `Manage ${name}, created ${created} (${id})`,
    created: (date: string): string => `Created ${date} ·`,
    lastUsed: "Last used",
    neverUsed: "Never used",
    usage: (today: number, month: number, limited: number): string =>
      `${today} today · ${month} in 30 days · ${limited} rate-limited`,
    confirm: "Revoke or rotate this key?",
    rotate: "Rotate",
    revoke: "Revoke",
    cancel: "Cancel",
    manage: "Manage",
  },
  contract: {
    problems: {
      address: "Enter a contract account address. It starts with C.",
      unavailable:
        "Contract-account sign-in is not available on this network yet. Sign in with a regular account (its address starts with G) instead.",
      mismatch:
        "That is not this challenge's entry signed for this account. Paste the signed entry, or the whole signed list.",
      other: "Something went wrong. Please try again.",
    } satisfies Record<ContractSignInProblem, string>,
    instructions: (account: string, network: string, ledger: number): string =>
      `Sign this authorization entry for ${account} with what controls the account, on ${network}, valid until ledger ${ledger} at the latest. It authorizes only the sign-in check: it moves no funds and costs no fee.`,
    entry: "authorization entry",
    signed: "Signed entry",
    signedHelper: "Paste the signed entry, or the whole signed list, as base64 XDR.",
    checking: "Checking the signature...",
    signIn: "Sign in",
    startOver: "Start over",
    account: "Contract account",
    accountHelper: "The C... address of your smart wallet.",
    network: "Network",
    getting: "Getting the challenge...",
    getChallenge: "Get the sign-in challenge",
  },
  email: {
    problems: {
      send: "We could not send a code. Check the address and try again in a minute.",
      invalid: "That code did not work. Check it, or send a new code.",
      expired: "That code expired. Send a new code.",
      verify: "We could not check the code. Try again.",
      other: "Email sign-in did not finish. Try again, or sign in with a Stellar wallet above.",
    } satisfies Record<EmailSignInProblem, string>,
    code: "Code",
    codeHelper: (digits: number, email: string): string =>
      `Enter the ${digits}-digit code we sent to ${email}. Only the newest code works.`,
    checking: "Checking the code...",
    verify: "Verify code",
    resendIn: (seconds: number): string => `Send a new code in ${seconds}s`,
    resend: "Send a new code",
    otherEmail: "Use a different email",
    email: "Email",
    emailHelper: "We email you a one-time code. No password needed.",
    sending: "Sending the code...",
    continue: "Continue with email",
  },
  accounts: {
    title: "Or continue with an account",
    choose: "Continue with Google, GitHub or email",
    verify: "Verify the account I signed in with",
    another: "Use another account",
    google: "Continue with Google",
    github: "Continue with GitHub",
    unavailable:
      "Account sign-in is not available right now. Sign in with a Stellar wallet above instead.",
  },
};

export type ApiKeysCopy = typeof en;

const es: ApiKeysCopy = {
  page: {
    eyebrow: "Desarrolladores",
    title: "Claves de API",
    introLead:
      "Inicia sesión con una billetera de Stellar, crea una clave y empieza a llamar a la API o al SDK de LumenWipe de inmediato. Tu clave se muestra una sola vez cuando la creas, así que guárdala en un lugar seguro. ¿Eres nuevo? Empieza con el",
    introOr: "o la",
    end: ".",
    quickstart: "inicio rápido del SDK",
    apiReference: "referencia de la API",
    sdkOverview: "descripción general del SDK",
  },
  panel: {
    announce: {
      signedIn: "Sesión iniciada.",
      signedOut: "Cerraste la sesión.",
      sessionEnded: "Tu sesión terminó. Vuelve a iniciar sesión para gestionar tus claves.",
    },
    wallets: (names) => `${names.slice(0, -1).join(", ")} o ${names.at(-1)}`,
    signIn: {
      signer_mismatch:
        "Tu billetera firmó con una cuenta distinta de la que conectó. Cambia a esa cuenta en la billetera y vuelve a intentarlo.",
      bad_signature: "No pudimos verificar la firma de tu billetera. Vuelve a intentarlo.",
      contract_account:
        "Esta es una cuenta de contrato. Inicia sesión abajo con una cuenta de contrato (C...).",
    },
    unavailableTitle: "La gestión de claves no está disponible ahora",
    unavailableLead:
      "El inicio de sesión y la gestión de claves están desactivados en este servidor, así que por ahora no se puede crear ninguna clave aquí. Vuelve a intentarlo en unos minutos. Mientras tanto, lee cómo funciona la autenticación en la",
    unavailableOr: "o empieza con la",
    revealed: "Copia tu clave ahora. No podrás volver a verla.",
    apiKey: "clave de API",
    saved: "Ya la guardé",
    restoring: "Buscando una sesión existente",
    signInTitle: "Inicia sesión para gestionar tus claves",
    signInBody:
      "Tu billetera firma un mensaje de un solo uso para demostrar que es dueña de la dirección. No es una transacción: no mueve fondos ni cuesta comisión.",
    waiting: "Esperando a tu billetera...",
    signInWallet: "Iniciar sesión con una billetera de Stellar",
    unsupportedTitle: (wallet) => `${wallet} no puede iniciar sesión aquí`,
    unsupported: (wallet, wallets, accounts) =>
      `Para iniciar sesión hace falta un mensaje firmado, y ${wallet} no puede firmarlo. Elige ${wallets}, o WalletConnect con una billetera móvil que firme mensajes.${accounts ? " También puedes continuar con Google, GitHub o correo abajo." : ""}`,
    contractTitle: "Firma a mano el desafío de la cuenta de contrato",
    contract: (wallets, accounts) =>
      `Esta cuenta es una cuenta de contrato (su dirección empieza con C, como las de las billeteras inteligentes con passkey), y la billetera no pudo firmar su inicio de sesión aquí. Obtén el desafío abajo, fírmalo con lo que controla la cuenta y pégalo de vuelta. También puedes iniciar sesión con una cuenta común (su dirección empieza con G) desde ${wallets}${accounts ? ", o continuar con Google, GitHub o correo" : ""}. La clave que le pertenece sirve para cada cuenta que analices o cierres, no solo para la suya.`,
    contractSummary: "Iniciar sesión con una cuenta de contrato (C...)",
    contractBody:
      "Una billetera inteligente inicia sesión con su propia lógica de autorización: LumenWipe comprueba la firma simulando en la red la verificación de la cuenta, así que quien esa lógica acepte puede gestionar las claves que le pertenecen a la cuenta.",
    noAccounts: (wallets) =>
      `El inicio de sesión con Google, GitHub y correo no está configurado aquí. Inicia sesión arriba con una billetera de Stellar: ${wallets} pueden firmar el mensaje de inicio de sesión.`,
    verifying: "Verificando tu cuenta",
    signedInAs: (address) => `Sesión iniciada como ${address}`,
    sessionEnds: "La sesión termina a las",
    signOut: "Cerrar sesión",
    loading: "Cargando tus claves",
    keys: "Tus claves",
    usage: (today, month) => `${today} solicitudes hoy · ${month} en los últimos 30 días`,
    noKeys: "Todavía no tienes claves activas.",
    lastUsedNote: "El último uso se actualiza menos de un minuto después de cada solicitud.",
    retired: (count) => `${count} revocadas o rotadas`,
  },
  how: {
    title: "Cómo funcionan las claves",
    limit: (keys) =>
      `Una billetera puede tener hasta ${keys} claves activas. Revoca una para crear otra.`,
    session: (minutes) =>
      `La sesión dura ${minutes} minutos y después vuelves a iniciarla. Solo sirve para gestionar claves; no es una clave de API.`,
    contract:
      "Una cuenta de contrato (C..., como una billetera inteligente con passkey) también puede tener claves. Firma una autorización de un solo uso en lugar de un mensaje, y su propio código decide quién puede firmar: cualquiera que ese código acepte puede gestionar las claves de la cuenta.",
    rate: (requests, seconds) =>
      `Cada clave tiene su propio límite de solicitudes: ${requests} solicitudes cada ${seconds} segundos de forma predeterminada.`,
    shownOnce:
      "Una clave nueva se muestra una sola vez. Guárdala en tu servidor y llama a la API desde tu backend, nunca desde una app en el navegador.",
    nextLead: "Siguiente: sigue el",
    nextOr: ", o lee la",
    nextAnd: "y la",
  },
  form: {
    title: "Crear una clave",
    label: "Etiqueta (opcional)",
    labelHelper: (max) => `Hasta ${max} caracteres, para que puedas distinguir tus claves.`,
    atLimit: (max) => `La etiqueta llegó al límite de ${max} caracteres.`,
    overLimit: (max) => `La etiqueta pasa el límite de ${max} caracteres.`,
    networks: "Redes",
    scopes: {
      all: "Todas las redes",
      mainnet: "Solo mainnet",
      testnet: "Solo testnet",
    },
    scopeHint:
      "El alcance se fija cuando se crea la clave; rotarla lo conserva. Una clave limitada a una red se rechaza en las rutas que no usan ninguna red.",
    problems: {
      label: (max) => `Usa hasta ${max} caracteres imprimibles.`,
      networks: () => "Elige todas las redes, solo mainnet o solo testnet.",
      limit: (max) => `Ya tienes ${max} claves activas. Revoca una para crear otra.`,
    },
    full: (max) =>
      `Tienes ${max} claves activas, el máximo que puede tener una billetera. Revoca o rota una en Gestionar para crear otra.`,
    create: "Crear la clave",
  },
  row: {
    untitled: "Clave sin nombre",
    usageUnavailable: "Uso no disponible",
    manageLabel: (name, created, id) => `Gestionar ${name}, creada el ${created} (${id})`,
    created: (date) => `Creada el ${date} ·`,
    lastUsed: "Último uso",
    neverUsed: "Nunca usada",
    usage: (today, month, limited) =>
      `${today} hoy · ${month} en 30 días · ${limited} con límite de solicitudes`,
    confirm: "¿Revocar o rotar esta clave?",
    rotate: "Rotar",
    revoke: "Revocar",
    cancel: "Cancelar",
    manage: "Gestionar",
  },
  contract: {
    problems: {
      address: "Ingresa la dirección de una cuenta de contrato. Empieza con C.",
      unavailable:
        "El inicio de sesión con cuenta de contrato todavía no está disponible en esta red. Inicia sesión con una cuenta común (su dirección empieza con G).",
      mismatch:
        "Esa no es la entrada de este desafío firmada para esta cuenta. Pega la entrada firmada, o la lista firmada completa.",
      other: "Algo salió mal. Vuelve a intentarlo.",
    },
    instructions: (account, network, ledger) =>
      `Firma esta entrada de autorización para ${account} con lo que controla la cuenta, en ${network}, válida a más tardar hasta el ledger ${ledger}. Solo autoriza la verificación del inicio de sesión: no mueve fondos ni cuesta comisión.`,
    entry: "entrada de autorización",
    signed: "Entrada firmada",
    signedHelper: "Pega la entrada firmada, o la lista firmada completa, como XDR en base64.",
    checking: "Comprobando la firma...",
    signIn: "Iniciar sesión",
    startOver: "Empezar de nuevo",
    account: "Cuenta de contrato",
    accountHelper: "La dirección C... de tu billetera inteligente.",
    network: "Red",
    getting: "Obteniendo el desafío...",
    getChallenge: "Obtener el desafío de inicio de sesión",
  },
  email: {
    problems: {
      send: "No pudimos enviar un código. Revisa la dirección y vuelve a intentarlo en un minuto.",
      invalid: "Ese código no funcionó. Revísalo o envía un código nuevo.",
      expired: "Ese código venció. Envía un código nuevo.",
      verify: "No pudimos comprobar el código. Vuelve a intentarlo.",
      other:
        "El inicio de sesión con correo no terminó. Vuelve a intentarlo, o inicia sesión arriba con una billetera de Stellar.",
    },
    code: "Código",
    codeHelper: (digits, email) =>
      `Ingresa el código de ${digits} dígitos que enviamos a ${email}. Solo funciona el código más reciente.`,
    checking: "Comprobando el código...",
    verify: "Verificar el código",
    resendIn: (seconds) => `Enviar un código nuevo en ${seconds} s`,
    resend: "Enviar un código nuevo",
    otherEmail: "Usar otro correo",
    email: "Correo",
    emailHelper: "Te enviamos por correo un código de un solo uso. No hace falta contraseña.",
    sending: "Enviando el código...",
    continue: "Continuar con correo",
  },
  accounts: {
    title: "O continúa con una cuenta",
    choose: "Continuar con Google, GitHub o correo",
    verify: "Verificar la cuenta con la que inicié sesión",
    another: "Usar otra cuenta",
    google: "Continuar con Google",
    github: "Continuar con GitHub",
    unavailable:
      "El inicio de sesión con cuenta no está disponible ahora. Inicia sesión arriba con una billetera de Stellar.",
  },
};

/** The copy of the API keys page: its sign-in, the keys and how they work. */
export const API_KEYS: Record<Locale, ApiKeysCopy> = { en, es };
