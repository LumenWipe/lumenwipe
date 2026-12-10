import type { Metadata } from "next";
import { appPageMetadata } from "@/lib/i18n/request-locale";

// A receipt exists only in the browser that saved it: nothing here is for a search engine.
export function generateMetadata(): Promise<Metadata> {
  return appPageMetadata("receipt", { robots: { index: false, follow: false } });
}

export default function ReceiptLayout({ children }: { children: React.ReactNode }) {
  return children;
}
