import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type APIResponse, type Page } from "@playwright/test";
import { HOMEPAGE_LINK } from "../../../config/discovery-links.mjs";
import { UMAMI_SCRIPT } from "../../../config/marketing-csp.mjs";
import { SECURITY_HEADERS, SIGNING_PERMISSIONS_POLICY } from "../../../config/security-headers.mjs";
import {
  pageScripts,
  prerenderedMarketingPages,
  scriptHash,
  WEBUSB_PATHS,
} from "../../../scripts/marketing-csp.mjs";
import { routeUmamiCollector } from "./fixtures";

// Headers do not depend on the viewport: one project is enough.
test.beforeEach(async ({ page }) => {
  test.skip(test.info().project.name !== "desktop", "viewport-independent");
  await routeUmamiCollector(page);
});

const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const NEXT_DIR = join(process.cwd(), ".next");

/** Every prerendered marketing page, as the build's own manifests list them. */
const MARKETING = prerenderedMarketingPages(
  readJson(join(NEXT_DIR, "app-path-routes-manifest.json")),
  readJson(join(NEXT_DIR, "prerender-manifest.json"))
);

/** The nonce policy of the app and sign-in routes and of a 404, per path, nonce as NONCE. */
const NONCE_POLICY: Record<string, string> = readJson(
  join(process.cwd(), "tests/unit/fixtures/nonce-csp-golden.json")
);
const NONCE_PATHS = Object.keys(NONCE_POLICY);

function csp(res: APIResponse): string {
  const values = res
    .headersArray()
    .filter((h) => h.name.toLowerCase() === "content-security-policy")
    .map((h) => h.value);
  expect(values, `${res.url()} sends exactly one Content-Security-Policy`).toHaveLength(1);
  return values[0];
}

for (const path of [...new Set([...MARKETING, ...NONCE_PATHS, ...WEBUSB_PATHS]), "/api/health"]) {
  test(`${path} carries every security header exactly once`, async ({ request }) => {
    const res = await request.get(path, { maxRedirects: 0 });
    const raw = res.headersArray();
    const signing = WEBUSB_PATHS.includes(path);
    for (const { key, value: base } of SECURITY_HEADERS) {
      const value = signing && key === "Permissions-Policy" ? SIGNING_PERMISSIONS_POLICY : base;
      const values = raw.filter((h) => h.name.toLowerCase() === key.toLowerCase());
      expect(
        values.map((h) => h.value),
        key
      ).toEqual([value]);
    }
  });
}

test("the app, sign-in and 404 responses keep today's nonce policy byte for byte", async ({
  request,
}) => {
  for (const path of NONCE_PATHS) {
    const res = await request.get(path);
    const policy = csp(res);
    const nonce = /'nonce-([A-Za-z0-9+/=]+)'/.exec(policy)?.[1];
    expect(nonce, path).toBeTruthy();
    expect(policy.replace(`'nonce-${nonce}'`, "'nonce-NONCE'"), path).toBe(NONCE_POLICY[path]);
    expect(res.headers()["cache-control"], path).toContain("no-store");
    const scripts = [...(await res.text()).matchAll(/<script\b([^>]*)>/gi)].map((m) => m[1]);
    for (const attrs of scripts.filter((a) => !a.includes('type="application/ld+json"'))) {
      expect(attrs, `${path}: every script carries the response's nonce`).toContain(
        `nonce="${nonce}"`
      );
    }
  }
});

test("every prerendered marketing page is cacheable and hashes exactly the scripts it serves", async ({
  request,
}) => {
  expect(MARKETING).toContain("/");
  for (const path of MARKETING) {
    const res = await request.get(path);
    expect(res.status(), path).toBe(200);
    const cacheControl = res.headers()["cache-control"] ?? "";
    expect(cacheControl, path).toContain("s-maxage=");
    expect(cacheControl, path).not.toMatch(/private|no-store/);

    const directives = csp(res).split("; ");
    const scriptSrc = directives
      .find((d) => d.startsWith("script-src "))!
      .split(" ")
      .slice(1);
    expect(scriptSrc, path).not.toContain("'unsafe-inline'");
    expect(scriptSrc, path).not.toContain("'unsafe-eval'");
    expect(
      scriptSrc.filter((s) => s.includes("nonce")),
      path
    ).toEqual([]);
    expect(directives, path).toContain("frame-ancestors 'none'");
    expect(directives, path).toContain("object-src 'none'");
    expect(directives.at(-1), path).toBe("report-to csp");

    const hashes = scriptSrc.filter((s) => s.startsWith("'sha256-")).sort();
    const served = [
      ...new Set(
        pageScripts(await res.text()).inline.map((body) => `'sha256-${scriptHash(body)}'`)
      ),
    ].sort();
    expect(served.length, path).toBeGreaterThan(0);
    expect(hashes, path).toEqual(served);
  }
});

// The CI a11y job builds with a placeholder Umami id; a build without one must load Umami nowhere.
const UMAMI_ID = process.env.NEXT_PUBLIC_UMAMI_WEBSITE_ID;

test("every marketing page loads the pinned Umami tracker with its redaction, reaching only its collector", async ({
  request,
}) => {
  for (const path of MARKETING) {
    const res = await request.get(path);
    const html = await res.text();
    const policy = csp(res);
    expect(`${policy}\n${html}`, path).not.toContain("cloud.umami.is");
    if (!UMAMI_ID) {
      // Read for what loads Umami, not for its name: the privacy policy names it.
      expect(policy, path).not.toMatch(/umami/i);
      expect(html, path).not.toContain(UMAMI_SCRIPT);
      expect(html, path).not.toContain("lumenwipeRedactAnalytics");
      continue;
    }
    const tags = [...html.matchAll(/<script\b([^>]*)>/gi)]
      .map((m) => m[1]!)
      .filter((attrs) => attrs.includes(`src="${UMAMI_SCRIPT}"`));
    expect(tags, path).toHaveLength(1);
    for (const attr of [
      `data-website-id="${UMAMI_ID}"`,
      'data-exclude-search="true"',
      'data-exclude-hash="true"',
      'data-before-send="lumenwipeRedactAnalytics"',
    ]) {
      expect(tags[0], path).toContain(` ${attr}`);
    }
    expect(html, path).toContain("<script>window.lumenwipeRedactAnalytics=function(");
    const directives = policy.split("; ");
    expect(
      directives.find((d) => d.startsWith("script-src ")),
      path
    ).toMatch(/^script-src 'self'( 'sha256-[A-Za-z0-9+/=]+')+$/);
    expect(directives, path).toContain("connect-src 'self' https://gateway.umami.is");
  }
});

test("a marketing page reports its view to Umami with no query, fragment or account", async ({
  page,
}) => {
  const beacons = await routeUmamiCollector(page);
  const account = "GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVW";
  await page.goto(`/faq?source=${account}#${account}`);
  if (!UMAMI_ID) {
    await page.waitForLoadState("networkidle");
    expect(beacons).toEqual([]);
    return;
  }
  await expect.poll(() => beacons.length).toBeGreaterThan(0);
  for (const beacon of beacons) {
    expect(beacon.method()).toBe("POST");
    expect(new URL(beacon.url()).pathname).toBe("/api/send");
    const { payload } = beacon.postDataJSON() as {
      payload: { website: string; url: string; referrer?: string };
    };
    expect(payload.website).toBe(UMAMI_ID);
    const url = new URL(payload.url, page.url());
    expect(url.pathname).toBe("/faq");
    expect(url.search).toBe("");
    expect(url.hash).toBe("");
    expect(JSON.stringify(payload)).not.toContain(account);
  }
});

test("no app, sign-in, signing or 404 route loads Umami or allows it in its policy", async ({
  request,
}) => {
  for (const path of new Set([...NONCE_PATHS, ...WEBUSB_PATHS])) {
    const res = await request.get(path);
    const served = `${csp(res)}\n${await res.text()}`;
    expect(served, path).not.toMatch(/umami/i);
    expect(served, path).not.toContain(UMAMI_SCRIPT);
  }
});

test("the pinned Umami tracker is served from this origin as JavaScript", async ({ request }) => {
  const res = await request.get(UMAMI_SCRIPT);
  expect(res.status()).toBe(200);
  expect(res.headers()["content-type"]).toMatch(/^(application|text)\/javascript\b/);
  expect(await res.text()).toMatch(/^\/\*! Umami tracker/);
});

test("the homepage alone carries the discovery Link header", async ({ request }) => {
  for (const path of [...MARKETING, ...NONCE_PATHS, "/api/health"]) {
    const res = await request.get(path, { maxRedirects: 0 });
    const links = res
      .headersArray()
      .filter((h) => h.name.toLowerCase() === "link")
      .map((h) => h.value);
    if (path === "/") expect(links, path).toEqual([HOMEPAGE_LINK]);
    else expect(links.join(", "), path).not.toMatch(/rel="(api-catalog|service-doc|describedby)"/);
  }
});

test("robots.txt carries the content signals in the group for every crawler", async ({
  request,
}) => {
  const res = await request.get("/robots.txt");
  expect(res.status()).toBe(200);
  const group = (await res.text()).split("\n\n")[0]!.split("\n");
  expect(group[0]).toBe("User-Agent: *");
  expect(group).toContain("Content-Signal: ai-train=no, search=yes, ai-input=yes");
});

test("/api gets no CSP", async ({ request }) => {
  const api = await request.get("/api/health");
  expect(api.headers()["content-security-policy"]).toBeUndefined();
});

/** Collects every CSP violation the page reports, from before its first script runs. */
async function watchViolations(page: Page): Promise<() => Promise<string[]>> {
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { cspViolations: string[] }).cspViolations = seen;
    document.addEventListener("securitypolicyviolation", (e) =>
      seen.push(`${e.effectiveDirective} ${e.blockedURI}`)
    );
  });
  return () =>
    page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations);
}

/** The navigation's own names per `<html lang>`, as `NAV` in lib/i18n/messages/nav.ts gives them. */
const NAV_NAMES = {
  en: { main: "Main", developers: "Developers" },
  "es-419": { main: "Principal", developers: "Desarrolladores" },
} as const;

/** The Developers menu opens only once React has hydrated the marketing navigation. */
async function expectHydrated(page: Page, path: string, lang: keyof typeof NAV_NAMES = "en") {
  const names = NAV_NAMES[lang];
  const developers = page
    .getByRole("navigation", { name: names.main })
    .getByRole("button", { name: names.developers });
  await developers.click();
  await expect(developers, `${path} hydrated`).toHaveAttribute("aria-expanded", "true");
}

for (const [path, lang] of [
  ["/", "en"],
  ["/faq", "en"],
  ["/es/faq", "es-419"],
  ["/security", "en"],
  ["/es/security", "es-419"],
  ["/security/reports", "en"],
  ["/es/security/reports", "es-419"],
  ["/how-it-works", "en"],
  ["/es/how-it-works", "es-419"],
  ["/registry", "en"],
  ["/blog", "en"],
  ["/blog/account-merge-on-stellar", "en"],
  ["/es/blog", "es-419"],
  ["/es/blog/how-do-i-remove-a-trustline-on-stellar", "es-419"],
  ["/terms", "en"],
  ["/es/privacy", "es-419"],
] as const) {
  test(`${path} runs under its hash policy with no violation`, async ({ page }) => {
    const violations = await watchViolations(page);
    const res = await page.goto(path);
    expect(res?.status()).toBe(200);
    await expect(page.locator("html")).toHaveAttribute("lang", lang);
    await expectHydrated(page, path, lang);
    expect(await violations()).toEqual([]);
  });
}

for (const [path, lang, title] of [
  ["/x/y/z", "en", /This page has\s*been closed/],
  ["/mainnet/nope", "en", /This page has\s*been closed/],
  ["/foo", "en", /This page has\s*been closed/],
  ["/blog/nope", "en", /This page has\s*been closed/],
  ["/esx", "en", /This page has\s*been closed/],
  ["/nope", "en", /This page has\s*been closed/],
  ["/es/nope", "es-419", /Esta página\s*ya se cerró/],
  ["/es/x/y", "es-419", /Esta página\s*ya se cerró/],
  ["/es/blog/nope", "es-419", /Esta página\s*ya se cerró/],
] as const) {
  test(`${path} answers 404 under the nonce policy, noindex, and hydrates`, async ({ page }) => {
    const violations = await watchViolations(page);
    const res = await page.goto(path);
    expect(res?.status()).toBe(404);
    expect((await res!.headerValue("content-security-policy")) ?? "").toMatch(
      /script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'(;|$)/
    );
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
    await expect(page.locator("html")).toHaveAttribute("lang", lang);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
    await expectHydrated(page, path, lang);
    expect(await violations()).toEqual([]);
  });
}

// A single unknown segment would otherwise reach the [network] segment and fail there with the
// bare error shell, which shows the 404 only after hydration: the server HTML alone carries it.
// The rewrite sends it to a path no route serves (config/network-ids.mjs), the same miss as
// /x/y/z, which is what keeps its status 404 on Vercel.
for (const path of ["/nope", "/foo", "/esx"]) {
  test(`${path} answers the full 404 in its server HTML, under its nonce`, async ({ request }) => {
    const res = await request.get(path);
    expect(res.status()).toBe(404);
    const nonce = /'nonce-([A-Za-z0-9+/=]+)'/.exec(csp(res))?.[1];
    expect(nonce).toBeTruthy();
    const html = await res.text();
    expect(html).toMatch(/<html lang="en"[ >]/);
    expect(html).not.toContain('id="__next_error__"');
    expect(html).toContain("<title>404 - Page Not Found</title>");
    expect([...html.matchAll(/<meta name="robots"[^>]*>/g)].map((m) => m[0])).toEqual([
      '<meta name="robots" content="noindex"/>',
    ]);
    expect(html).toMatch(/<h1\b[^>]*>This page has<br\/>been closed\.<\/h1>/);
    const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)].map((m) => m[1]);
    expect(scripts.length).toBeGreaterThan(0);
    for (const attrs of scripts.filter((a) => !a.includes('type="application/ld+json"'))) {
      expect(attrs, "every script carries the response's nonce").toContain(`nonce="${nonce}"`);
    }
  });
}

// An unknown post is a routing miss too: each locale's post route lists its slugs and takes no
// other (dynamicParams = false), so its server HTML is the full 404 in that locale.
for (const [path, lang, title] of [
  ["/blog/nope", "en", "404 - Page Not Found"],
  ["/es/blog/nope", "es-419", "404 - Página no encontrada"],
] as const) {
  test(`${path} answers the full 404 in its server HTML`, async ({ request }) => {
    const res = await request.get(path);
    expect(res.status()).toBe(404);
    const html = await res.text();
    expect(html).toMatch(new RegExp(`<html lang="${lang}"[ >]`));
    expect(html).not.toContain('id="__next_error__"');
    expect(html).toContain(`<title>${title}</title>`);
  });
}

test("a single unknown segment's RSC payload answers 404", async ({ request }) => {
  const res = await request.get("/nope.rsc");
  expect(res.status()).toBe(404);
});

test("the report receiver answers 204 and echoes nothing", async ({ request }) => {
  const res = await request.post("/api/csp-report", {
    headers: { "content-type": "application/reports+json" },
    data: JSON.stringify([
      {
        type: "csp-violation",
        body: { effectiveDirective: "img-src", blockedURL: "https://a.example/x" },
      },
    ]),
  });
  expect(res.status()).toBe(204);
  expect(res.headers()["cache-control"]).toBe("no-store");
  expect(await res.text()).toBe("");
});

test("security.txt is served as UTF-8 plain text with its contact", async ({ request }) => {
  const res = await request.get("/.well-known/security.txt");
  expect(res.status()).toBe(200);
  expect(res.headers()["content-type"]).toMatch(/^text\/plain; charset=utf-8$/i);
  expect(await res.text()).toContain("Contact: mailto:security@lumenwipe.com");
});
