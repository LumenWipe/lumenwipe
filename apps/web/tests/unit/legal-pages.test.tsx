import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import sitemap from "@/app/sitemap";
import EnglishTerms from "@/app/(marketing)/terms/page";
import EnglishPrivacy from "@/app/(marketing)/privacy/page";
import SpanishTerms from "@/app/(marketing-es)/es/terms/page";
import SpanishPrivacy from "@/app/(marketing-es)/es/privacy/page";
import LegalPage from "@/components/marketing/LegalPage";
import MarketingFooter from "@/components/marketing/MarketingFooter";
import { LOCALES } from "@/lib/i18n/locale";
import { CONTACT_EMAIL, LEGAL_DRAFT, type LegalDoc } from "@/lib/site/legal";
import { localePath, NOINDEX_PAGES } from "@/lib/site/pages";
import { siteUrl } from "@/lib/site/url";
import { legalText } from "./fixtures/legal-text";

type Requirement = [name: string, en: RegExp, es: RegExp];

const EM_DASH = String.fromCharCode(0x2014);

// Each content requirement of the pages, as the sentence that meets it in each language.
const BOTH: Requirement[] = [
  [
    "keys are not stored or logged",
    /does not store or log your secret key|never receives, stores or logs your secret key/,
    /no guarda ni registra su clave secreta|nunca recibe, guarda ni registra su clave secreta/,
  ],
  [
    "signing happens in the browser",
    /signed in your browser or in your wallet/,
    /se firma en su navegador o en su wallet/,
  ],
  [
    "exchange closes pass through a shared relay account in the same transaction",
    /shared relay account.*in the same transaction/,
    /relay account \(cuenta intermedia que reenvía el saldo\) compartida.*en la misma transacción/,
  ],
  ["the contact address", new RegExp(CONTACT_EMAIL), new RegExp(CONTACT_EMAIL)],
];

const TERMS: Requirement[] = [
  [
    "the service is provided as is, without warranty",
    /provided as is.*without any warranty/,
    /tal cual.*sin garantía alguna/,
  ],
  ["closing is irreversible", /irreversible/, /irreversible/],
  [
    "the user is responsible for the destination and the memo",
    /responsible for the destination address and.*the memo/,
    /responsable de la dirección de destino y.*del memo/,
  ],
  [
    "the user verifies each transaction before signing",
    /responsible for reviewing each transaction before you sign it/,
    /responsable de revisar cada transacción antes de firmarla/,
  ],
  [
    "the user complies with the laws that apply to them",
    /complying with the laws that apply to you/,
    /cumplir las leyes que le aplican/,
  ],
  [
    "third-party networks, wallets and protocols are outside the project's control",
    /does not operate or control/,
    /no opera ni controla/,
  ],
  ["network fees", /Stellar network fee/, /comisión de red de Stellar/],
  [
    "the relay forward may fall short and late funds are not forwarded",
    /up to 0\.01 XLM less.*not included in the forward/,
    /hasta 0\.01 XLM menos que ese saldo.*no se incluyen en el reenvío/,
  ],
  [
    "fee sponsorship is discretionary",
    /Sponsorship is discretionary/,
    /El patrocinio es discrecional/,
  ],
  ["limitation of liability", /Limitation of liability/, /Limitación de responsabilidad/],
  ["changes to the terms", /These terms may change/, /Estos términos pueden cambiar/],
  [
    "the governing law and venue",
    /laws of Colombia.*courts of Barranquilla/,
    /leyes de Colombia.*jueces de Barranquilla/,
  ],
  ["the minimum age", /age of majority.*at least 18/, /mayoría de edad.*al menos 18/],
  [
    "which language version prevails",
    /Spanish version prevails for users in Colombia/,
    /prevalece la versión en español para los usuarios en Colombia/,
  ],
  [
    "that using the service accepts the terms",
    /By using the service you accept these terms/,
    /Al usar el servicio, usted acepta estos términos/,
  ],
];

const PRIVACY: Requirement[] = [
  [
    "the data controller",
    /Miguel Nieto, Barranquilla, Colombia/,
    /Miguel Nieto, Barranquilla, Colombia/,
  ],
  ["the analytics tools", /Vercel Web Analytics.*Umami Cloud/, /Vercel Web Analytics.*Umami Cloud/],
  [
    "what the stats store records when a close completes",
    /records its transaction hash, its network, the number of accounts closed, the XLM amount and the time/,
    /registra el hash de su transacción, su red, el número de cuentas cerradas, el monto en XLM y la hora/,
  ],
  [
    "that the public feed lists transaction hashes anyone can look up",
    /show the transaction hashes of recent completed closes.*ledger itself cannot be erased/,
    /muestran los hashes de transacción de los cierres completados recientes.*no se puede borrar/,
  ],
  [
    "the wallet connection provider",
    /WalletConnect \(operated by Reown\)/,
    /WalletConnect \(operado por Reown\)/,
  ],
  [
    "browser storage and how to clear it",
    /IndexedDB.*session storage.*local storage.*clearing this site's data/,
    /IndexedDB.*almacenamiento de sesión.*almacenamiento local.*eliminando los datos de este sitio/,
  ],
  [
    "the data and RPC providers",
    /Stellar RPC providers.*Horizon providers/,
    /Proveedores de Stellar RPC.*Proveedores de Horizon/,
  ],
  [
    "the API key sign-in provider",
    /Pollar offers Google, GitHub and email sign-in/,
    /Pollar ofrece inicio de sesión con Google, GitHub y correo/,
  ],
  [
    "that the key owner's address is stored and kept after revocation",
    /wallet address of its owner.*kept after a key is revoked.*no expiry/,
    /dirección de la wallet de su titular.*se conservan después de revocar una clave.*sin vencimiento/,
  ],
  ["retention", /API logs: 30 days/, /Registros de la API: 30 días/],
  [
    "the habeas data response times",
    /within 10 business days.*Article 14.*within 15 business days.*Article 15/,
    /dentro de los 10 días hábiles.*artículo 14.*dentro de los 15 días hábiles.*artículo 15/,
  ],
  ["how to request deletion", /To have them deleted, write to/, /Para que se eliminen, escriba a/],
];

const PAGES: Record<LegalDoc, Requirement[]> = {
  terms: [...BOTH, ...TERMS],
  privacy: [...BOTH, ...PRIVACY],
};

beforeAll(() => setSystemTime(new Date("2026-12-04T00:00:00Z")));
afterAll(() => setSystemTime());

for (const [doc, requirements] of Object.entries(PAGES) as [LegalDoc, Requirement[]][]) {
  for (const locale of LOCALES) {
    describe(localePath(locale, `/${doc}`), () => {
      const text = legalText(doc, locale);

      for (const [name, en, es] of requirements) {
        test(`states ${name}`, () => {
          expect(text).toMatch(locale === "en" ? en : es);
        });
      }

      test("contains no em dash", () => {
        expect(text).not.toContain(EM_DASH);
      });

      test(`${LEGAL_DRAFT ? "shows" : "leaves out"} the draft notice`, () => {
        const html = renderToStaticMarkup(<LegalPage doc={doc} locale={locale} />);
        expect(html.includes("data-legal-draft")).toBe(LEGAL_DRAFT);
        if (LEGAL_DRAFT) {
          expect(text).toContain(
            locale === "en"
              ? "Published for review; may change before it takes effect."
              : "Publicado para revisión; puede cambiar antes de entrar en vigor."
          );
        }
      });
    });
  }
}

describe("the four legal routes", () => {
  const ROUTES = ["/terms", "/privacy", "/es/terms", "/es/privacy"];

  test(`are ${LEGAL_DRAFT ? "noindex and out of" : "indexed and in"} the sitemap`, () => {
    const urls = sitemap().map((entry) => entry.url);
    for (const route of ROUTES) {
      expect(NOINDEX_PAGES.includes(route)).toBe(LEGAL_DRAFT);
      expect(urls.includes(siteUrl(route))).toBe(!LEGAL_DRAFT);
    }
  });

  test("each renders its own document in its own language", () => {
    const html = [EnglishTerms, EnglishPrivacy, SpanishTerms, SpanishPrivacy].map((Page) =>
      renderToStaticMarkup(<Page />)
    );
    expect(html[0]).toContain("Terms of Use");
    expect(html[1]).toContain("Privacy Policy");
    expect(html[2]).toContain("Términos de uso");
    expect(html[3]).toContain("Política de privacidad");
  });
});

test("the footer links both pages in each language", () => {
  for (const locale of LOCALES) {
    const html = renderToStaticMarkup(<MarketingFooter locale={locale} />);
    expect(html).toContain(`href="${localePath(locale, "/terms")}"`);
    expect(html).toContain(`href="${localePath(locale, "/privacy")}"`);
  }
});
