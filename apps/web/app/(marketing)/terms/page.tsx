import LegalPage, { legalMetadata } from "@/components/marketing/LegalPage";

export const metadata = legalMetadata("terms", "en");

export default function EnglishTermsPage() {
  return <LegalPage doc="terms" locale="en" />;
}
