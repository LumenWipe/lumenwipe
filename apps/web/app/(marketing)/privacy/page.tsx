import LegalPage, { legalMetadata } from "@/components/marketing/LegalPage";

export const metadata = legalMetadata("privacy", "en");

export default function EnglishPrivacyPage() {
  return <LegalPage doc="privacy" locale="en" />;
}
