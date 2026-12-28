// @nestjs/core 12 is ESM; @nestjs/throttler 6 still require()s it, which Bun rejects if the first load is that require() racing the async ESM graph.
await import("@nestjs/core");

// Before anything loads config/networks.ts, as the import of upstream-client below does.
if (process.env.LUMENWIPE_RUN_INTEGRATION) await import("./setup-env");

const { afterEach } = await import("bun:test");
const { resetUpstreamHolds } = await import("../src/lib/stellar/upstream-client");
const { resetPathQuoteCache } = await import("../src/lib/stellar/path-quote-cache");
// A 429 or a kept route answer in one test would otherwise reach every test after it.
afterEach(resetUpstreamHolds);
afterEach(resetPathQuoteCache);
export {};
