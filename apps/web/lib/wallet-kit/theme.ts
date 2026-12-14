import type { SwkAppTheme } from "@creit-tech/stellar-wallets-kit/types";

export const WALLET_KIT_THEME: SwkAppTheme = {
  background: "hsl(var(--surface-raised))",
  "background-secondary": "hsl(var(--surface-sunken))",
  "foreground-strong": "hsl(var(--fg))",
  foreground: "hsl(var(--fg))",
  "foreground-secondary": "hsl(var(--fg-muted))",
  primary: "hsl(var(--accent))",
  "primary-foreground": "hsl(var(--accent-fg))",
  transparent: "rgba(0, 0, 0, 0)",
  lighter: "hsl(var(--surface))",
  light: "hsl(var(--surface))",
  "light-gray": "hsl(var(--line-strong))",
  gray: "hsl(var(--fg-subtle))",
  danger: "hsl(var(--danger-fg))",
  border: "hsl(var(--line))",
  shadow: "none",
  "border-radius": "1rem",
  "font-family": "var(--font-body, system-ui), system-ui, sans-serif",
};
