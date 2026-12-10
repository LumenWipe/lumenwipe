import type { Metadata } from "next";
import PageTitle from "@/components/layout/PageTitle";
import { appPageMetadata } from "@/lib/i18n/request-locale";

// The page is a client component and cannot export metadata, so its title is set here, on the
// server, where the root layout's template turns it into "Cosign a transaction | LumenWipe".
// The server words it in the browser's language; PageTitle in the one the app shows.
export function generateMetadata(): Promise<Metadata> {
  return appPageMetadata("cosign");
}

export default function CosignLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-canvas">
      <main>{children}</main>
      <PageTitle page="cosign" />
    </div>
  );
}
