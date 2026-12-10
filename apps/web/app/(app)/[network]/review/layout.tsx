import type { Metadata } from "next";
import PageTitle from "@/components/layout/PageTitle";
import { appPageMetadata } from "@/lib/i18n/request-locale";

// The page is a client component and cannot export metadata, so its title is set here, on the
// server, where the root layout's template turns it into "Review the plan | LumenWipe".
// The server words it in the browser's language; PageTitle in the one the app shows.
export function generateMetadata(): Promise<Metadata> {
  return appPageMetadata("review");
}

export default function ReviewLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      {children}
      <PageTitle page="review" />
    </>
  );
}
