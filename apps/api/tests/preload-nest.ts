// @nestjs/core 12 is ESM; @nestjs/throttler 6 still require()s it, which Bun rejects if the first load is that require() racing the async ESM graph.
await import("@nestjs/core");

const { afterEach } = await import("bun:test");
const { resetUpstreamHolds } = await import("../src/lib/stellar/upstream-client");
// A 429 in one test would otherwise refuse that origin to every test after it.
afterEach(resetUpstreamHolds);
export {};
