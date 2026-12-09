"use client";

import { cn } from "@/lib/utils/cn";
import { NETWORK_NAME, type Network } from "@/config/networks";
import { Badge } from "@/components/ui/badge";
import { useLocale } from "@/lib/i18n/locale-context";
import { SHELL } from "@/lib/i18n/messages/app/shell";

interface NetworkBadgeProps {
  network: Network;
  /** Says what the network's funds are, for a screen where that decides what is at stake. */
  detailed?: boolean;
  className?: string;
}

export default function NetworkBadge({ network, detailed = false, className }: NetworkBadgeProps) {
  const detail = SHELL[useLocale()].networkDetail;
  return (
    <Badge
      tone={network === "testnet" ? "warning" : "accent"}
      className={cn("font-mono", className)}
    >
      {detailed ? detail[network] : NETWORK_NAME[network]}
    </Badge>
  );
}
