import LegalPage, { legalMetadata } from "@/components/marketing/LegalPage";

export const metadata = legalMetadata("privacy", "es");

export default function SpanishPrivacyPage() {
  return <LegalPage doc="privacy" locale="es" />;
}
