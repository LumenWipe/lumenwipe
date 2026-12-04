import { describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import { marketingPolicy } from "@/config/marketing-csp.mjs";
import { LOCALES } from "@/lib/i18n/locale";
import { proxy } from "@/proxy";
import { legalText } from "./fixtures/legal-text";

const DIRECTIVES = ["connect-src", "frame-src"];

/** The host of every source `policy` allows in the directives a third party is reached through. */
function thirdPartyHosts(policy: string): string[] {
  return policy
    .split(";")
    .map((directive) => directive.trim().split(/\s+/))
    .filter(([name]) => DIRECTIVES.includes(name!))
    .flatMap(([, ...sources]) => sources)
    .filter((source) => /^[a-z]+:\/\//.test(source))
    .map((source) => new URL(source).hostname);
}

function proxyPolicy(path: string): string {
  const csp = proxy(new NextRequest(`https://www.lumenwipe.com${path}`)).headers.get(
    "Content-Security-Policy"
  );
  if (!csp) throw new Error(`proxy set no Content-Security-Policy for ${path}`);
  return csp;
}

// The nonce policy of the app and of the API keys page, and the marketing pages' hash policy with
// Umami turned on, the widest each one gets.
const POLICIES = [
  proxyPolicy("/mainnet"),
  proxyPolicy("/api-keys"),
  marketingPolicy({ hashes: [], umami: true }),
];
const HOSTS = [...new Set(POLICIES.flatMap(thirdPartyHosts))].sort();

function unmentioned(hosts: readonly string[], text: string): string[] {
  return hosts.filter((host) => !text.includes(host));
}

describe("the privacy policy names every third-party host the Content Security Policy allows", () => {
  test("the policies allow the third parties the policy lists", () => {
    expect(HOSTS).toContain("relay.walletconnect.org");
    expect(HOSTS).toContain("sdk.api.pollar.xyz");
    expect(HOSTS).toContain("gateway.umami.is");
    expect(HOSTS).toContain("verify.walletconnect.com");
    expect(HOSTS).toContain("www.youtube-nocookie.com");
  });

  for (const locale of LOCALES) {
    test(`${locale}: every host is named`, () => {
      expect(unmentioned(HOSTS, legalText("privacy", locale))).toEqual([]);
    });
  }

  test("a host added to a policy without a mention is reported", () => {
    const added = thirdPartyHosts("connect-src 'self' https://collector.example.org");
    expect(unmentioned([...HOSTS, ...added], legalText("privacy", "en"))).toEqual([
      "collector.example.org",
    ]);
  });
});
