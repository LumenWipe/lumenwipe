import LegalPage, { legalMetadata } from "@/components/marketing/LegalPage";

export const metadata = legalMetadata("terms", "es");

export default function SpanishTermsPage() {
  return <LegalPage doc="terms" locale="es" />;
}
