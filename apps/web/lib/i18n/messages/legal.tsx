import type { ReactNode } from "react";
import type { Locale } from "@/lib/i18n/locale";

/** A paragraph, or a bulleted list of items. */
export type LegalBlock = ReactNode | { list: readonly ReactNode[] };

export interface LegalSection {
  heading: string;
  blocks: readonly LegalBlock[];
}

/** The links a page's sentences place, each drawn by the page with its text from `linkText`. */
export interface LegalLinks {
  terms: ReactNode;
  privacy: ReactNode;
  email: ReactNode;
  stats: ReactNode;
  securityPolicy: ReactNode;
  license: ReactNode;
}

/** Figures the sentences state, taken from the code that enforces them. */
export interface LegalFacts {
  /** How far, in XLM, the relay's forward may fall under the balance read before signing. */
  forwardTolerance: string;
}

interface LegalDocCopy {
  metadata: { title: string; description: string };
  heading: string;
  sections: (links: LegalLinks, facts: LegalFacts) => readonly LegalSection[];
}

const en = {
  eyebrow: "Legal",
  updated: (date: string): string => `Last updated ${date}.`,
  linkText: {
    terms: "Terms of Use",
    privacy: "Privacy Policy",
    stats: "stats page",
    securityPolicy: "security policy",
    license: "Apache License 2.0",
  },
  terms: {
    metadata: {
      title: "Terms of use",
      description:
        "The terms for using LumenWipe: what the service does, what you are responsible for, fees, the relay account, liability and the law that applies.",
    },
    heading: "Terms of Use",
    sections: (links: LegalLinks, facts: LegalFacts): readonly LegalSection[] => [
      {
        heading: "About these terms",
        blocks: [
          "These terms govern your use of the LumenWipe website at lumenwipe.com, its web app and the hosted LumenWipe API (together, the service). LumenWipe is an open-source project run by its maintainers. It is not a company or any other legal entity.",
          <>
            By using the service you accept these terms and the {links.privacy}. If you do not
            accept them, do not use the service.
          </>,
          "These terms are published in English and in Spanish, and both versions are equally binding. If they differ, the Spanish version prevails for users in Colombia and the English version prevails everywhere else.",
        ],
      },
      {
        heading: "Who can use the service",
        blocks: [
          "You must have reached the age of majority where you live, and you must be at least 18 years old.",
        ],
      },
      {
        heading: "What the service does",
        blocks: [
          "The service helps you close a Stellar account. It reads the account, plans the steps that remove what keeps it open, and builds unsigned transactions for those steps. The final transaction merges the account into the destination you choose.",
          "The service is non-custodial. Every transaction is signed in your browser or in your wallet. LumenWipe does not store or log your secret key or seed phrase, and no request to the API carries one.",
          "Before you sign each transaction, the web app checks it against the choices you made and refuses to sign one that does anything else. That check reduces risk; it does not remove it.",
        ],
      },
      {
        heading: "Your responsibilities",
        blocks: [
          {
            list: [
              "Closing a Stellar account is irreversible. Once a transaction is confirmed by the network, nobody can reverse, cancel or refund it.",
              "You are responsible for the destination address and, when the destination needs one, the memo. A wrong address, or a missing or wrong memo, can lose the funds.",
              "You are responsible for reviewing each transaction before you sign it.",
              "You are responsible for keeping your keys, your wallet and your devices secure.",
              "You are responsible for complying with the laws that apply to you, including tax law and any restriction on digital assets where you live.",
              "You must not use the service to break the law, to attack or overload it, or to interfere with other users.",
            ],
          },
        ],
      },
      {
        heading: "Exchange closes and the relay account",
        blocks: [
          "Where the service offers closes to an exchange, your account is merged into a shared relay account, and in the same transaction the relay account forwards the balance to the exchange address with your memo. The merge and the forward succeed or fail together.",
          `The forward is based on the balance read before you sign. It may be up to ${facts.forwardTolerance} XLM less than that balance, to pay the transaction's network fee. Funds that arrive in your account between that read and the transaction's submission are not included in the forward.`,
          "Whether and when an exchange credits a deposit is up to the exchange.",
        ],
      },
      {
        heading: "Fees",
        blocks: [
          "LumenWipe charges no service fee. Each transaction pays the Stellar network fee, which comes out of the account being closed and reduces what arrives at the destination.",
          "Where the service offers fee sponsorship, a fee sponsor may pay the network fee of a close transaction instead. Sponsorship is discretionary: it is limited by daily budgets and per-transaction rules, and it can be refused, reduced or withdrawn at any time.",
          "A token conversion you choose goes through a third-party swap service, whose own fee is part of the quote you accept. Exchanges, wallets and protocols may charge their own fees, which LumenWipe does not control.",
        ],
      },
      {
        heading: "Third-party networks, wallets and protocols",
        blocks: [
          "The service works with the Stellar network and with wallets, exchanges, DeFi protocols and data providers that LumenWipe does not operate or control. Their availability, behavior, fees and terms are their own, and LumenWipe is not responsible for them.",
          "When the service cannot close a position or carry out a step safely, it shows it as a blocker and stops instead of acting on it.",
        ],
      },
      {
        heading: "Testnet and the playground",
        blocks: [
          "The testnet app and the playground at playground.lumenwipe.com run on the Stellar test network, whose assets have no value. The playground creates and holds a throwaway testnet account for each demo. Never send real funds to it.",
        ],
      },
      {
        heading: "Using the API",
        blocks: [
          "If you use the hosted API, directly or through the LumenWipe SDK, you must keep your API keys secret and respect the rate limits. API keys can be rate limited or revoked at any time, including to stop abuse or to protect the service.",
          "If you integrate the API into a product or service that you offer to others, you agree to indemnify the maintainers against claims by third parties that arise from your integration or from your breach of these terms, except to the extent a claim is caused by the maintainers' own intent or gross negligence. This paragraph does not apply to anyone who uses the service only as a consumer.",
        ],
      },
      {
        heading: "Open-source software",
        blocks: [
          <>
            LumenWipe&apos;s source code is published under the {links.license}. That license
            governs your use of the code. These terms govern your use of the hosted service.
          </>,
        ],
      },
      {
        heading: "No warranty",
        blocks: [
          "To the extent the law allows, the service is provided as is and as available, without any warranty, express or implied, including of accuracy, of fitness for a particular purpose and of uninterrupted availability.",
        ],
      },
      {
        heading: "Limitation of liability",
        blocks: [
          "To the extent the law allows, the maintainers are not liable for any loss arising from your use of the service, including lost funds, lost profits, a wrong destination or memo, a failure of a third party, or an outage of the network or of the service.",
          "Nothing in these terms limits liability for intent (dolo) or gross negligence (culpa grave), or any consumer right that the law does not allow to be waived, including under the Colombian consumer statute (Ley 1480 de 2011) and the mandatory law of the country where you live.",
        ],
      },
      {
        heading: "Changes",
        blocks: [
          "The service may change, be limited or stop at any time.",
          "These terms may change. The date at the top of this page is the date of the current version. Material changes are announced on this page before they take effect, and using the service after they take effect means you accept them.",
        ],
      },
      {
        heading: "Governing law",
        blocks: [
          "These terms are governed by the laws of Colombia, and disputes are subject to the courts of Barranquilla, Colombia. If you are a consumer, this does not take away the protection of the mandatory rules of the country where you live or your right to bring a claim there.",
        ],
      },
      {
        heading: "Security reports and contact",
        blocks: [
          <>Report a security vulnerability as the {links.securityPolicy} describes.</>,
          <>Write to {links.email} with any question about these terms.</>,
        ],
      },
    ],
  },
  privacy: {
    metadata: {
      title: "Privacy policy",
      description:
        "What data LumenWipe processes, who receives it, how long it is kept and how to exercise your rights. LumenWipe never receives your secret key.",
    },
    heading: "Privacy Policy",
    sections: (links: LegalLinks): readonly LegalSection[] => [
      {
        heading: "Who is responsible",
        blocks: [
          <>
            LumenWipe is an open-source project run by its maintainers. It is not a company or any
            other legal entity. The person responsible for processing personal data (the data
            controller, or Responsable del Tratamiento) is Miguel Nieto, Barranquilla, Colombia, who
            can be reached at {links.email}.
          </>,
          "This policy follows Colombian data protection law (Ley 1581 de 2012 and Decreto 1377 de 2013, compiled in Decreto 1074 de 2015) and, for visitors in the European Union, Article 13 of the General Data Protection Regulation (GDPR).",
          "It covers lumenwipe.com, its web app and the hosted LumenWipe API. It is published in English and in Spanish, and both versions are equally binding. If they differ, the Spanish version prevails for users in Colombia and the English version prevails everywhere else.",
        ],
      },
      {
        heading: "What LumenWipe never collects",
        blocks: [
          "LumenWipe never receives, stores or logs your secret key or seed phrase. Every transaction is signed in your browser or in your wallet, and no request to the API carries a secret key. A secret key you type into the app is held only in the page's memory, and is cleared when the close completes or stops, when you leave the flow and when you choose Forget key.",
          "LumenWipe's own code sets one cookie, and only if you sign in to manage API keys: __Secure-lw_integrator_session holds that sign-in session for at most 30 minutes and is sent only to LumenWipe's API key endpoints (/api/integrator). The close flow and the informational pages set no cookies.",
        ],
      },
      {
        heading: "Closing an account",
        blocks: [
          "To plan and build a close, the web app sends the API the address of the account being closed, the destination address, your answers to the plan's questions and, when the destination needs one, the memo. To submit, it sends the signed transaction. Your browser reaches the API through the web server, which does not pass your IP address on to the API.",
          "The API keeps no record of who closed which account. Its logs never contain request bodies, memos, exchange destinations, signed transactions or IP addresses, and any other account address in them is cut to its first and last four characters plus a keyed hash.",
          "Where the service offers closes to an exchange, your account is merged into a shared relay account that forwards the balance to the exchange in the same transaction, so the relay account appears next to your account on the public ledger.",
          "Stellar is a public ledger. Every transaction you sign and submit, with its accounts, amounts and memo, is published on it, anyone can read it, and nobody can erase it.",
        ],
      },
      {
        heading: "Public close statistics",
        blocks: [
          "When a close completes, the API records its transaction hash, its network, the number of accounts closed, the XLM amount and the time, and adds them to running totals and to a count per day. No account address is stored with them.",
          <>
            The public {links.stats} and its feed show the transaction hashes of recent completed
            closes, with their XLM amount and time. Anyone can look a transaction hash up on the
            public ledger and see the accounts involved, and the ledger itself cannot be erased.
          </>,
        ],
      },
      {
        heading: "Page analytics",
        blocks: [
          "Vercel Web Analytics runs on every page and receives the address of each page you view, with the query string and the fragment removed and receipt ids replaced.",
          "On the informational pages only, and only when it is turned on, Umami Cloud also receives that redacted address, the page title, the redacted address of the page you came from, the site's host name, and your browser's screen size and language. Its script is served from this site, sets no cookies, and sends its data to gateway.umami.is.",
          "The web app sends no custom analytics events, so neither tool receives an account address, a transaction, a memo or a key.",
        ],
      },
      {
        heading: "Wallet connections",
        blocks: [
          "When you connect a wallet, the connection runs between your browser and that wallet, and the wallet sees the transactions you ask it to sign. The wallet connection library keeps the connected wallet's address in your browser's local storage, so the connection can be restored, until you disconnect.",
          "If you connect a mobile wallet through WalletConnect (operated by Reown), the connection, including the transactions sent to your wallet to sign, passes through its servers: relay.walletconnect.org, relay.walletconnect.com, pulse.walletconnect.org, api.web3modal.org and explorer-api.walletconnect.com, with its verification frame loaded from verify.walletconnect.com and verify.walletconnect.org.",
        ],
      },
      {
        heading: "Providers contacted on your behalf",
        blocks: [
          "To read an account and build its close, the API contacts these providers and sends each one only what it needs:",
          {
            list: [
              "Stellar RPC providers, today mainnet.sorobanrpc.com and soroban-rpc.mainnet.stellar.gateway.fm on mainnet and soroban-testnet.stellar.org on testnet: reads of the account and its contracts, transactions to simulate, and signed transactions to submit.",
              "Horizon providers, today horizon.stellar.org and horizon.stellar.lobstr.co on mainnet and horizon-testnet.stellar.org and rpc.ankr.com on testnet: the account, its offers, claimable balances and operations, and payment paths for its assets.",
              "StellarIndex: the account address and network, to list the Soroban tokens the account has received and the approvals it has granted and, on mainnet, when no Horizon provider answers, its trustlines, orders and signers.",
              "OctoPos, on mainnet: the account address, to find its DeFi positions.",
              "The Soroswap API: the token and the amount, for a quote, and the account address, to build a conversion you chose.",
              "The xBull swap API, where the service offers it on mainnet: the token and the amount, for a quote, and the account address and minimum output, to build a conversion you chose.",
              "The XOXNO swap API, on mainnet: the token and the amount, for a quote.",
            ],
          },
          "The website is hosted by Vercel, which receives every request your browser makes to it, including your IP address, under its own policy. The API, its data and its logs are hosted by Google Cloud in the United States (region us-central1).",
        ],
      },
      {
        heading: "Rate limiting and security reports",
        blocks: [
          "To limit abuse, the web server counts requests in an Upstash Redis store. It never stores your IP address there: each counter holds only a keyed hash of the route, the day and the address, which cannot be reversed, and expires 24 hours after it was last counted. The API counts requests that carry no valid key by IP address in memory only, for the length of its rate-limit window.",
          "When your browser reports a Content Security Policy violation, the web server logs only the violated directive and the blocked origin.",
        ],
      },
      {
        heading: "Integrator API keys",
        blocks: [
          "To create and manage API keys on the API keys page, you sign in with a Stellar wallet by signing a message, with a contract account by signing an authorization the API simulates on its RPC providers, or, when it is turned on, with Pollar.",
          "Pollar offers Google, GitHub and email sign-in, through sdk.api.pollar.xyz and server.api.pollar.xyz, and provides a Stellar account that signs in for you. For an email sign-in, Pollar receives your email address and the one-time code you type; LumenWipe never receives either. Pollar keeps its session in your browser's local storage.",
          "For each key, the API stores a hash of the key (never the key itself), the wallet address of its owner, the label and networks you choose, its rate limit, and when it was created, rotated, revoked and last used. Usage is stored as daily request counts per key and per owner. Creating, rotating or revoking a key writes a log line in which the owner's address is cut to its first and last four characters plus a keyed hash.",
          <>
            The owner&apos;s wallet address is the one address LumenWipe keeps durably. Key records
            are kept after a key is revoked, marked as revoked, with no expiry. To have them
            deleted, write to {links.email} from the email address you want the answer sent to; you
            may be asked to sign a message with that wallet to show that it is yours.
          </>,
          "When a sign-in challenge is used, the API keeps a hash of it, with no address, until the challenge expires, at most five minutes after it was issued, so that it cannot be used twice.",
        ],
      },
      {
        heading: "Embedded videos",
        blocks: [
          "Videos are embedded from www.youtube-nocookie.com. Nothing is requested from YouTube until you press play. Then your browser requests the video from YouTube, under YouTube's own policy.",
        ],
      },
      {
        heading: "What stays in your browser",
        blocks: [
          {
            list: [
              "A close in progress (IndexedDB), so that it can resume: the network, the account, the destination, the memo, whether it goes through the relay account, and the hashes of its transactions, never a signed transaction. It is deleted 7 days after its last update, unless it holds a transaction whose outcome is unknown.",
              "Receipts of completed closes (IndexedDB): the account, the destination, the memo, the transaction hashes, the fees and the XLM received, until you delete them.",
              "Your answers for the close in the current tab, and whether you accepted the risk notice (session storage), until you close the tab.",
              "The address of the connected wallet and, if you used it, the Pollar session (local storage).",
              "The language you chose in the app (local storage), until you clear this site's data.",
            ],
          },
          "LumenWipe does not send this data anywhere. You can delete receipts in the app, and you can remove all of it by clearing this site's data in your browser's settings.",
        ],
      },
      {
        heading: "The playground",
        blocks: [
          "The playground at playground.lumenwipe.com runs on the Stellar test network. It keeps each demo session, with the testnet accounts it created and their key encrypted, in its own Upstash Redis store until 72 hours after the session last changed, and it counts requests with a keyed hash of the IP address in the same way as the website.",
        ],
      },
      {
        heading: "Purposes and legal bases",
        blocks: [
          "LumenWipe processes this data only to run the service: to build and submit the closes you ask for, to issue and manage API keys, to keep the service secure and protect it from abuse, to publish aggregate close statistics, and to learn which pages are used.",
          "Under the GDPR, the processing needed to provide what you ask for (closes and API keys) is based on Article 6(1)(b), and security, abuse prevention, statistics and page analytics are based on the legitimate interest in running a safe service that works (Article 6(1)(f)).",
          "Under Colombian law, you authorize this processing by using the service and, for API keys, by signing in, which is unequivocal conduct under Article 7 of Decreto 1377 de 2013. LumenWipe does not process sensitive data, and the service is not meant for anyone under 18.",
        ],
      },
      {
        heading: "Retention",
        blocks: [
          {
            list: [
              "API logs: 30 days.",
              "Counted closes and daily close counts: 400 days, then deleted automatically. Running totals have no expiry.",
              "Hashes of transactions the API built: 30 days, then deleted automatically.",
              "API key records: kept after revocation, with no expiry, until you ask for them to be deleted.",
              "Daily usage counts per key owner: 400 days, then deleted automatically.",
              "Used sign-in challenges: until the challenge expires, then deleted automatically.",
              "Website rate-limit counters: 24 hours after they were last counted.",
              "Data in your browser: as described above.",
              "Data held by Vercel, Google Cloud, Upstash, WalletConnect, Pollar, YouTube and the providers named above: as their own policies set.",
            ],
          },
        ],
      },
      {
        heading: "Sharing and international transfers",
        blocks: [
          "LumenWipe does not sell personal data and does not share it for advertising. It shares data only with the providers named in this policy, as each section describes, and when the law requires it.",
          "Those providers process data in the United States and in other countries outside Colombia and the European Union. Under Colombian law, the United States is among the countries the Superintendencia de Industria y Comercio recognizes as having an adequate level of protection. Under the GDPR, a transfer needed to provide what you ask for is based on Article 49(1)(b), and any other transfer on the safeguards the provider offers.",
        ],
      },
      {
        heading: "Your rights",
        blocks: [
          "Under Article 8 of Ley 1581 de 2012, you can know, update and correct your personal data; ask for proof of your authorization; be told how your data has been used; revoke your authorization or ask for your data to be deleted, unless a legal or contractual duty requires keeping it; access your data free of charge; and file a complaint with the Superintendencia de Industria y Comercio (SIC) once you have used the procedure below.",
          "Under the GDPR, you can ask for access to your data, its correction or deletion, a restriction of its processing and a copy in a portable format, you can object to processing based on legitimate interest, and you can complain to the data protection authority where you live or work.",
          "Some data cannot be changed or deleted: anything published on the Stellar ledger, and what third-party providers hold under their own policies. LumenWipe also holds nothing that links a close to you, so to act on a request about an address it may ask you to show that you control it, for example by signing a message with that wallet.",
        ],
      },
      {
        heading: "How to make a request",
        blocks: [
          <>
            Write to {links.email} with your name, what you are asking for, the address or key it
            concerns, and how to reach you.
          </>,
          "A query (consulta) is answered within 10 business days of the day it is received. If that is not possible, you are told why, and it is answered within 5 more business days (Ley 1581 de 2012, Article 14).",
          "A claim (reclamo) to correct, update or delete data, or about a breach of this policy, is answered within 15 business days of the day after it is received. If that is not possible, you are told why, and it is answered within 8 more business days. An incomplete claim is returned to you within 5 days of its receipt to be completed, and one not completed within two months of that request is treated as withdrawn (Ley 1581 de 2012, Article 15).",
          "A request under the GDPR is answered within one month (Article 12(3)).",
        ],
      },
      {
        heading: "Security",
        blocks: [
          <>
            The API&apos;s data and logs can be read only by the maintainers with access to the
            Google Cloud project that runs it. Report a security vulnerability as the{" "}
            {links.securityPolicy} describes.
          </>,
        ],
      },
      {
        heading: "Changes to this policy",
        blocks: [
          <>
            This policy may change. The date at the top of this page is the date of the current
            version, and material changes are announced on this page before they take effect. The{" "}
            {links.terms} explain the rest of how the service may be used.
          </>,
        ],
      },
    ],
  },
};

export type LegalCopy = Omit<typeof en, "terms" | "privacy"> & {
  terms: LegalDocCopy;
  privacy: LegalDocCopy;
};

const es: LegalCopy = {
  eyebrow: "Legal",
  updated: (date: string): string => `Última actualización: ${date}.`,
  linkText: {
    terms: "Términos de uso",
    privacy: "Política de privacidad",
    stats: "página de estadísticas",
    securityPolicy: "política de seguridad",
    license: "Licencia Apache 2.0",
  },
  terms: {
    metadata: {
      title: "Términos de uso",
      description:
        "Los términos para usar LumenWipe: qué hace el servicio, de qué es usted responsable, las comisiones, la relay account, la responsabilidad y la ley aplicable.",
    },
    heading: "Términos de uso",
    sections: (links: LegalLinks, facts: LegalFacts): readonly LegalSection[] => [
      {
        heading: "Sobre estos términos",
        blocks: [
          "Estos términos rigen el uso que usted haga del sitio web de LumenWipe en lumenwipe.com, de su aplicación web y de la API alojada de LumenWipe (en conjunto, el servicio). LumenWipe es un proyecto de código abierto que mantienen sus mantenedores. No es una empresa ni ningún otro tipo de persona jurídica.",
          <>
            Al usar el servicio, usted acepta estos términos y la {links.privacy}. Si no los acepta,
            no use el servicio.
          </>,
          "Estos términos se publican en inglés y en español, y ambas versiones son igualmente vinculantes. Si difieren, prevalece la versión en español para los usuarios en Colombia y la versión en inglés en el resto del mundo.",
        ],
      },
      {
        heading: "Quién puede usar el servicio",
        blocks: [
          "Usted debe haber alcanzado la mayoría de edad del lugar donde vive y tener al menos 18 años.",
        ],
      },
      {
        heading: "Qué hace el servicio",
        blocks: [
          "El servicio le ayuda a cerrar una cuenta de Stellar. Lee la cuenta, planifica los pasos que eliminan lo que la mantiene abierta y arma transacciones sin firmar para esos pasos. La transacción final hace el merge (fusión que cierra la cuenta y envía su saldo) de la cuenta hacia el destino que usted elija.",
          "El servicio es no custodial. Cada transacción se firma en su navegador o en su wallet. LumenWipe no guarda ni registra su clave secreta ni su frase semilla, y ninguna solicitud a la API la contiene.",
          "Antes de que usted firme cada transacción, la aplicación web la compara con las opciones que usted eligió y se niega a firmar una que haga cualquier otra cosa. Esa verificación reduce el riesgo; no lo elimina.",
        ],
      },
      {
        heading: "Sus responsabilidades",
        blocks: [
          {
            list: [
              "Cerrar una cuenta de Stellar es irreversible. Una vez que la red confirma una transacción, nadie puede revertirla, cancelarla ni reembolsarla.",
              "Usted es responsable de la dirección de destino y, cuando el destino lo requiere, del memo. Una dirección equivocada, o un memo faltante o equivocado, puede hacer perder los fondos.",
              "Usted es responsable de revisar cada transacción antes de firmarla.",
              "Usted es responsable de mantener seguros sus claves, su wallet y sus dispositivos.",
              "Usted es responsable de cumplir las leyes que le aplican, incluidas las tributarias y cualquier restricción sobre activos digitales en el lugar donde vive.",
              "Usted no debe usar el servicio para infringir la ley, para atacarlo o sobrecargarlo, ni para interferir con otros usuarios.",
            ],
          },
        ],
      },
      {
        heading: "Cierres hacia exchanges y la relay account",
        blocks: [
          "Donde el servicio ofrece cierres hacia un exchange, su cuenta se fusiona con una relay account (cuenta intermedia que reenvía el saldo) compartida y, en la misma transacción, la relay account reenvía el saldo a la dirección del exchange con su memo. La fusión y el reenvío se completan o fallan juntos.",
          `El reenvío se basa en el saldo leído antes de que usted firme. Puede ser hasta ${facts.forwardTolerance} XLM menos que ese saldo, para pagar la comisión de red de la transacción. Los fondos que lleguen a su cuenta entre esa lectura y el envío de la transacción no se incluyen en el reenvío.`,
          "Si un exchange acredita un depósito, y cuándo, depende del exchange.",
        ],
      },
      {
        heading: "Comisiones",
        blocks: [
          "LumenWipe no cobra comisión de servicio. Cada transacción paga la comisión de red de Stellar, que sale de la cuenta que se cierra y reduce lo que llega al destino.",
          "Donde el servicio ofrece patrocinio de comisiones, un patrocinador puede pagar en su lugar la comisión de red de una transacción de cierre. El patrocinio es discrecional: está limitado por presupuestos diarios y por reglas por transacción, y puede negarse, reducirse o retirarse en cualquier momento.",
          "Una conversión de tokens que usted elija pasa por un servicio de intercambio de terceros, cuya propia comisión forma parte de la cotización que usted acepta. Los exchanges, las wallets y los protocolos pueden cobrar sus propias comisiones, que LumenWipe no controla.",
        ],
      },
      {
        heading: "Redes, wallets y protocolos de terceros",
        blocks: [
          "El servicio funciona con la red Stellar y con wallets, exchanges, protocolos DeFi y proveedores de datos que LumenWipe no opera ni controla. Su disponibilidad, su funcionamiento, sus comisiones y sus términos son propios, y LumenWipe no es responsable de ellos.",
          "Cuando el servicio no puede cerrar una posición o ejecutar un paso de forma segura, lo muestra como un bloqueo y se detiene en lugar de actuar.",
        ],
      },
      {
        heading: "Testnet y el playground",
        blocks: [
          "La aplicación de testnet y el playground en playground.lumenwipe.com funcionan en la red de pruebas de Stellar, cuyos activos no tienen valor. El playground crea y custodia una cuenta desechable de testnet para cada demostración. Nunca envíe fondos reales a ella.",
        ],
      },
      {
        heading: "Uso de la API",
        blocks: [
          "Si usted usa la API alojada, directamente o mediante el SDK de LumenWipe, debe mantener en secreto sus claves de API y respetar los límites de uso. Las claves de API pueden limitarse o revocarse en cualquier momento, incluso para detener un abuso o proteger el servicio.",
          "Si usted integra la API en un producto o servicio que ofrece a otros, se obliga a mantener indemnes a los mantenedores frente a reclamaciones de terceros que surjan de su integración o de su incumplimiento de estos términos, salvo en la medida en que la reclamación se deba a dolo o culpa grave de los mantenedores. Este párrafo no aplica a quien usa el servicio solo como consumidor.",
        ],
      },
      {
        heading: "Software de código abierto",
        blocks: [
          <>
            El código fuente de LumenWipe se publica bajo la {links.license}. Esa licencia rige el
            uso que usted haga del código. Estos términos rigen el uso que usted haga del servicio
            alojado.
          </>,
        ],
      },
      {
        heading: "Sin garantía",
        blocks: [
          "En la medida en que la ley lo permita, el servicio se ofrece tal cual y según su disponibilidad, sin garantía alguna, expresa o implícita, incluidas las de exactitud, de idoneidad para un fin determinado y de disponibilidad ininterrumpida.",
        ],
      },
      {
        heading: "Limitación de responsabilidad",
        blocks: [
          "En la medida en que la ley lo permita, los mantenedores no son responsables de ninguna pérdida que surja del uso del servicio, incluidos fondos perdidos, lucro cesante, un destino o memo equivocado, una falla de un tercero o una interrupción de la red o del servicio.",
          "Nada de lo dispuesto en estos términos limita la responsabilidad por dolo o culpa grave, ni ningún derecho del consumidor al que la ley no permita renunciar, incluidos los del Estatuto del Consumidor de Colombia (Ley 1480 de 2011) y los de las normas imperativas del país donde usted vive.",
        ],
      },
      {
        heading: "Cambios",
        blocks: [
          "El servicio puede cambiar, limitarse o dejar de prestarse en cualquier momento.",
          "Estos términos pueden cambiar. La fecha al inicio de esta página es la de la versión vigente. Los cambios importantes se anuncian en esta página antes de entrar en vigor, y usar el servicio después de que entren en vigor significa que usted los acepta.",
        ],
      },
      {
        heading: "Ley aplicable",
        blocks: [
          "Estos términos se rigen por las leyes de Colombia, y las controversias se someten a los jueces de Barranquilla, Colombia. Si usted es consumidor, esto no le quita la protección de las normas imperativas del país donde vive ni su derecho a presentar una reclamación allí.",
        ],
      },
      {
        heading: "Reportes de seguridad y contacto",
        blocks: [
          <>Reporte una vulnerabilidad de seguridad como lo describe la {links.securityPolicy}.</>,
          <>Escriba a {links.email} con cualquier pregunta sobre estos términos.</>,
        ],
      },
    ],
  },
  privacy: {
    metadata: {
      title: "Política de privacidad",
      description:
        "Qué datos trata LumenWipe, quién los recibe, cuánto tiempo se conservan y cómo ejercer sus derechos. LumenWipe nunca recibe su clave secreta.",
    },
    heading: "Política de privacidad",
    sections: (links: LegalLinks): readonly LegalSection[] => [
      {
        heading: "Responsable del Tratamiento",
        blocks: [
          <>
            LumenWipe es un proyecto de código abierto que mantienen sus mantenedores. No es una
            empresa ni ningún otro tipo de persona jurídica. El Responsable del Tratamiento de los
            datos personales es Miguel Nieto, Barranquilla, Colombia, a quien puede escribir a{" "}
            {links.email}.
          </>,
          "Esta política sigue la ley colombiana de protección de datos (Ley 1581 de 2012 y Decreto 1377 de 2013, compilado en el Decreto 1074 de 2015) y, para los visitantes en la Unión Europea, el artículo 13 del Reglamento General de Protección de Datos (RGPD).",
          "Cubre lumenwipe.com, su aplicación web y la API alojada de LumenWipe. Se publica en inglés y en español, y ambas versiones son igualmente vinculantes. Si difieren, prevalece la versión en español para los usuarios en Colombia y la versión en inglés en el resto del mundo.",
        ],
      },
      {
        heading: "Lo que LumenWipe nunca recopila",
        blocks: [
          "LumenWipe nunca recibe, guarda ni registra su clave secreta ni su frase semilla. Cada transacción se firma en su navegador o en su wallet, y ninguna solicitud a la API contiene una clave secreta. Una clave secreta que usted escriba en la aplicación se mantiene solo en la memoria de la página, y se borra cuando el cierre termina o se detiene, cuando usted sale del flujo y cuando elige Forget key.",
          "El propio código de LumenWipe usa una sola cookie, y solo si usted inicia sesión para administrar claves de API: __Secure-lw_integrator_session guarda esa sesión por un máximo de 30 minutos y solo se envía a los endpoints de claves de API de LumenWipe (/api/integrator). El flujo de cierre y las páginas informativas no usan cookies.",
        ],
      },
      {
        heading: "Cerrar una cuenta",
        blocks: [
          "Para planificar y armar un cierre, la aplicación web envía a la API la dirección de la cuenta que se cierra, la dirección de destino, sus respuestas a las preguntas del plan y, cuando el destino lo requiere, el memo. Para enviarlo a la red, envía la transacción firmada. Su navegador llega a la API a través del servidor web, que no le pasa su dirección IP a la API.",
          "La API no guarda ningún registro de quién cerró qué cuenta. Sus registros nunca contienen cuerpos de solicitudes, memos, destinos de exchanges, transacciones firmadas ni direcciones IP, y cualquier otra dirección de cuenta en ellos se recorta a sus primeros y últimos cuatro caracteres más un hash con clave.",
          "Donde el servicio ofrece cierres hacia un exchange, su cuenta se fusiona con una relay account (cuenta intermedia que reenvía el saldo) compartida que reenvía el saldo al exchange en la misma transacción, así que la relay account aparece junto a su cuenta en el registro público.",
          "Stellar es un registro público. Cada transacción que usted firma y envía, con sus cuentas, montos y memo, se publica en él, cualquiera puede leerla y nadie puede borrarla.",
        ],
      },
      {
        heading: "Estadísticas públicas de cierres",
        blocks: [
          "Cuando un cierre termina, la API registra el hash de su transacción, su red, el número de cuentas cerradas, el monto en XLM y la hora, y los suma a los totales acumulados y a un conteo por día. No se guarda ninguna dirección de cuenta con ellos.",
          <>
            La {links.stats} pública y su feed muestran los hashes de transacción de los cierres
            completados recientes, con su monto en XLM y su hora. Cualquiera puede buscar un hash de
            transacción en el registro público y ver las cuentas involucradas, y el registro mismo
            no se puede borrar.
          </>,
        ],
      },
      {
        heading: "Analítica de páginas",
        blocks: [
          "Vercel Web Analytics funciona en todas las páginas y recibe la dirección de cada página que usted visita, sin la cadena de consulta ni el fragmento, y con los identificadores de recibos reemplazados.",
          "Solo en las páginas informativas, y solo cuando está activado, Umami Cloud también recibe esa dirección depurada, el título de la página, la dirección depurada de la página de la que usted viene, el nombre del sitio, y el tamaño de pantalla y el idioma de su navegador. Su script se sirve desde este sitio, no usa cookies y envía sus datos a gateway.umami.is.",
          "La aplicación web no envía eventos de analítica propios, así que ninguna de las dos herramientas recibe una dirección de cuenta, una transacción, un memo ni una clave.",
        ],
      },
      {
        heading: "Conexiones de wallets",
        blocks: [
          "Cuando usted conecta una wallet, la conexión ocurre entre su navegador y esa wallet, y la wallet ve las transacciones que usted le pide firmar. La librería de conexión de wallets guarda la dirección de la wallet conectada en el almacenamiento local de su navegador, para poder restaurar la conexión, hasta que usted la desconecta.",
          "Si usted conecta una wallet móvil mediante WalletConnect (operado por Reown), la conexión, incluidas las transacciones enviadas a su wallet para firmar, pasa por sus servidores: relay.walletconnect.org, relay.walletconnect.com, pulse.walletconnect.org, api.web3modal.org y explorer-api.walletconnect.com, y su marco de verificación se carga desde verify.walletconnect.com y verify.walletconnect.org.",
        ],
      },
      {
        heading: "Proveedores contactados en su nombre",
        blocks: [
          "Para leer una cuenta y armar su cierre, la API contacta a estos proveedores y le envía a cada uno solo lo que necesita:",
          {
            list: [
              "Proveedores de Stellar RPC, hoy mainnet.sorobanrpc.com y soroban-rpc.mainnet.stellar.gateway.fm en mainnet y soroban-testnet.stellar.org en testnet: lecturas de la cuenta y de sus contratos, transacciones para simular y transacciones firmadas para enviar.",
              "Proveedores de Horizon, hoy horizon.stellar.org y horizon.stellar.lobstr.co en mainnet y horizon-testnet.stellar.org y rpc.ankr.com en testnet: la cuenta, sus órdenes, saldos reclamables y operaciones, y rutas de pago para sus activos.",
              "StellarIndex: la dirección de la cuenta y la red, para listar los tokens de Soroban que la cuenta ha recibido y las aprobaciones que ha otorgado, y, en mainnet, cuando ningún proveedor de Horizon responde, sus trustlines, órdenes y firmantes.",
              "OctoPos, en mainnet: la dirección de la cuenta, para encontrar sus posiciones DeFi.",
              "La API de Soroswap: el token y el monto, para una cotización, y la dirección de la cuenta, para armar una conversión que usted eligió.",
              "La API de intercambio de XOXNO, en mainnet: el token y el monto, para una cotización.",
              "La API de intercambio de xBull, donde el servicio la ofrece en mainnet: el token y el monto, para una cotización, y la dirección de la cuenta y el monto mínimo a recibir, para armar una conversión que usted eligió.",
              "La API de intercambio de XOXNO, en mainnet: el token y el monto, para una cotización.",
            ],
          },
          "El sitio web está alojado en Vercel, que recibe cada solicitud que su navegador le hace, incluida su dirección IP, bajo su propia política. La API, sus datos y sus registros están alojados en Google Cloud en los Estados Unidos (región us-central1).",
        ],
      },
      {
        heading: "Límites de uso y reportes de seguridad",
        blocks: [
          "Para limitar los abusos, el servidor web cuenta las solicitudes en un almacén Upstash Redis. Nunca guarda allí su dirección IP: cada contador contiene solo un hash con clave de la ruta, el día y la dirección, que no se puede revertir, y vence 24 horas después del último conteo. La API cuenta por dirección IP las solicitudes que no llevan una clave válida solo en memoria, durante su ventana de límite de uso.",
          "Cuando su navegador reporta una infracción de la Content Security Policy, el servidor web registra solo la directiva infringida y el origen bloqueado.",
        ],
      },
      {
        heading: "Claves de API para integradores",
        blocks: [
          "Para crear y administrar claves de API en la página de claves de API, usted inicia sesión con una wallet de Stellar firmando un mensaje, con una cuenta de contrato firmando una autorización que la API simula en sus proveedores de RPC o, cuando está activado, con Pollar.",
          "Pollar ofrece inicio de sesión con Google, GitHub y correo electrónico, a través de sdk.api.pollar.xyz y server.api.pollar.xyz, y provee una cuenta de Stellar que inicia sesión por usted. En un inicio de sesión por correo, Pollar recibe su dirección de correo y el código de un solo uso que usted escribe; LumenWipe nunca recibe ninguno de los dos. Pollar guarda su sesión en el almacenamiento local de su navegador.",
          "Por cada clave, la API guarda un hash de la clave (nunca la clave misma), la dirección de la wallet de su titular, la etiqueta y las redes que usted elige, su límite de uso, y cuándo se creó, se rotó, se revocó y se usó por última vez. El uso se guarda como conteos diarios de solicitudes por clave y por titular. Crear, rotar o revocar una clave escribe una línea de registro en la que la dirección del titular se recorta a sus primeros y últimos cuatro caracteres más un hash con clave.",
          <>
            La dirección de la wallet del titular es la única dirección que LumenWipe conserva de
            forma duradera. Los registros de claves se conservan después de revocar una clave,
            marcados como revocados, sin vencimiento. Para que se eliminen, escriba a {links.email}{" "}
            desde la dirección de correo a la que quiere recibir la respuesta; puede que se le pida
            firmar un mensaje con esa wallet para demostrar que es suya.
          </>,
          "Cuando se usa un desafío de inicio de sesión, la API guarda un hash de él, sin ninguna dirección, hasta que el desafío vence, como máximo cinco minutos después de emitido, para que no pueda usarse dos veces.",
        ],
      },
      {
        heading: "Videos incrustados",
        blocks: [
          "Los videos se incrustan desde www.youtube-nocookie.com. No se le solicita nada a YouTube hasta que usted presiona reproducir. Entonces su navegador solicita el video a YouTube, bajo la propia política de YouTube.",
        ],
      },
      {
        heading: "Lo que queda en su navegador",
        blocks: [
          {
            list: [
              "Un cierre en curso (IndexedDB), para poder reanudarlo: la red, la cuenta, el destino, el memo, si pasa por la relay account y los hashes de sus transacciones, nunca una transacción firmada. Se elimina 7 días después de su última actualización, salvo que contenga una transacción cuyo resultado se desconoce.",
              "Recibos de cierres completados (IndexedDB): la cuenta, el destino, el memo, los hashes de transacción, las comisiones y el XLM recibido, hasta que usted los elimina.",
              "Sus respuestas para el cierre en la pestaña actual, y si usted aceptó el aviso de riesgo (almacenamiento de sesión), hasta que cierra la pestaña.",
              "La dirección de la wallet conectada y, si usted lo usó, la sesión de Pollar (almacenamiento local).",
              "El idioma que usted eligió en la aplicación (almacenamiento local), hasta que borre los datos de este sitio.",
            ],
          },
          "LumenWipe no envía estos datos a ninguna parte. Usted puede eliminar los recibos en la aplicación, y puede borrarlo todo eliminando los datos de este sitio en la configuración de su navegador.",
        ],
      },
      {
        heading: "El playground",
        blocks: [
          "El playground en playground.lumenwipe.com funciona en la red de pruebas de Stellar. Guarda cada sesión de demostración, con las cuentas de testnet que creó y su clave cifrada, en su propio almacén Upstash Redis hasta 72 horas después del último cambio de la sesión, y cuenta las solicitudes con un hash con clave de la dirección IP, igual que el sitio web.",
        ],
      },
      {
        heading: "Finalidades y bases legales",
        blocks: [
          "LumenWipe trata estos datos solo para prestar el servicio: armar y enviar los cierres que usted pide, emitir y administrar claves de API, mantener el servicio seguro y protegerlo de abusos, publicar estadísticas agregadas de cierres y saber qué páginas se usan.",
          "Según el RGPD, el tratamiento necesario para prestar lo que usted pide (cierres y claves de API) se basa en el artículo 6, apartado 1, letra b), y la seguridad, la prevención de abusos, las estadísticas y la analítica de páginas se basan en el interés legítimo en prestar un servicio seguro y que funcione (artículo 6, apartado 1, letra f).",
          "Según la ley colombiana, usted autoriza este tratamiento al usar el servicio y, para las claves de API, al iniciar sesión, lo que constituye una conducta inequívoca según el artículo 7 del Decreto 1377 de 2013. LumenWipe no trata datos sensibles, y el servicio no está dirigido a menores de 18 años.",
        ],
      },
      {
        heading: "Conservación",
        blocks: [
          {
            list: [
              "Registros de la API: 30 días.",
              "Cierres contados y conteos diarios de cierres: 400 días, y luego se eliminan automáticamente. Los totales acumulados no vencen.",
              "Hashes de las transacciones que armó la API: 30 días, y luego se eliminan automáticamente.",
              "Registros de claves de API: se conservan después de la revocación, sin vencimiento, hasta que usted pida su eliminación.",
              "Conteos diarios de uso por titular de clave: 400 días, y luego se eliminan automáticamente.",
              "Desafíos de inicio de sesión usados: hasta que el desafío vence, y luego se eliminan automáticamente.",
              "Contadores de límite de uso del sitio web: 24 horas después del último conteo.",
              "Datos en su navegador: como se describe arriba.",
              "Datos en poder de Vercel, Google Cloud, Upstash, WalletConnect, Pollar, YouTube y los proveedores mencionados arriba: según sus propias políticas.",
            ],
          },
        ],
      },
      {
        heading: "Transmisión y transferencias internacionales",
        blocks: [
          "LumenWipe no vende datos personales ni los comparte con fines publicitarios. Solo los comparte con los proveedores mencionados en esta política, como describe cada sección, y cuando la ley lo exige.",
          "Esos proveedores tratan datos en los Estados Unidos y en otros países fuera de Colombia y de la Unión Europea. Según la ley colombiana, los Estados Unidos están entre los países que la Superintendencia de Industria y Comercio reconoce con un nivel adecuado de protección. Según el RGPD, una transferencia necesaria para prestar lo que usted pide se basa en el artículo 49, apartado 1, letra b), y cualquier otra en las garantías que ofrece el proveedor.",
        ],
      },
      {
        heading: "Sus derechos",
        blocks: [
          "Según el artículo 8 de la Ley 1581 de 2012, usted puede conocer, actualizar y rectificar sus datos personales; solicitar prueba de su autorización; ser informado del uso que se ha dado a sus datos; revocar su autorización o solicitar la supresión de sus datos, salvo que un deber legal o contractual exija conservarlos; acceder a sus datos de forma gratuita; y presentar una queja ante la Superintendencia de Industria y Comercio (SIC) después de haber agotado el procedimiento que sigue.",
          "Según el RGPD, usted puede solicitar el acceso a sus datos, su rectificación o supresión, la limitación de su tratamiento y una copia en un formato portable, puede oponerse al tratamiento basado en el interés legítimo, y puede presentar una reclamación ante la autoridad de protección de datos del lugar donde vive o trabaja.",
          "Algunos datos no se pueden cambiar ni eliminar: todo lo publicado en el registro de Stellar, y lo que los proveedores externos conservan bajo sus propias políticas. Además, LumenWipe no guarda nada que vincule un cierre con usted, así que para atender una solicitud sobre una dirección puede pedirle que demuestre que la controla, por ejemplo firmando un mensaje con esa wallet.",
        ],
      },
      {
        heading: "Cómo presentar una solicitud",
        blocks: [
          <>
            Escriba a {links.email} con su nombre, lo que solicita, la dirección o clave a la que se
            refiere y cómo contactarlo.
          </>,
          "Una consulta se atiende dentro de los 10 días hábiles siguientes a la fecha de su recibo. Si no es posible, se le informan los motivos y se atiende dentro de los 5 días hábiles siguientes (Ley 1581 de 2012, artículo 14).",
          "Un reclamo para corregir, actualizar o suprimir datos, o por un incumplimiento de esta política, se atiende dentro de los 15 días hábiles contados a partir del día siguiente a su recibo. Si no es posible, se le informan los motivos y se atiende dentro de los 8 días hábiles siguientes. Si un reclamo está incompleto, se le pide completarlo dentro de los 5 días siguientes a su recibo, y si no lo completa dentro de los dos meses siguientes a esa solicitud, se entiende que desistió de él (Ley 1581 de 2012, artículo 15).",
          "Una solicitud según el RGPD se atiende dentro de un mes (artículo 12, apartado 3).",
        ],
      },
      {
        heading: "Seguridad",
        blocks: [
          <>
            Los datos y los registros de la API solo pueden leerlos los mantenedores con acceso al
            proyecto de Google Cloud que la ejecuta. Reporte una vulnerabilidad de seguridad como lo
            describe la {links.securityPolicy}.
          </>,
        ],
      },
      {
        heading: "Cambios en esta política",
        blocks: [
          <>
            Esta política puede cambiar. La fecha al inicio de esta página es la de la versión
            vigente, y los cambios importantes se anuncian en esta página antes de entrar en vigor.
            Los {links.terms} explican el resto de las condiciones de uso del servicio.
          </>,
        ],
      },
    ],
  },
};

export const LEGAL: Record<Locale, LegalCopy> = { en, es };
