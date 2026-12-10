import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AppModule } from "@/app.module";
import { RateLimiter } from "@/auth/rate-limiter";
import { JsonLogger } from "@/common/json-logger";
import { configureApp } from "@/configure-app";
import * as exchangeRegistry from "@/lib/exchange-registry";

const KEY = "e2e_envelope_key";
const GOLDEN = join(import.meta.dir, "..", "unit", "fixtures", "i18n-golden", "envelope-text.json");

type Call = (http: ReturnType<INestApplication["getHttpServer"]>) => request.Test;

const plan = "/v1/testnet/close/plan";
const auth = { Authorization: `Bearer ${KEY}` };

/** Every envelope the API answers with before, around or instead of a controller. */
const CASES: Record<string, Call> = {
  invalidJson: (http) =>
    request(http).post(plan).set(auth).set("Content-Type", "application/json").send("{not json"),
  tooLarge: (http) =>
    request(http)
      .post(plan)
      .set(auth)
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ pad: "x".repeat(200 * 1024) })),
  charset: (http) =>
    request(http)
      .post(plan)
      .set(auth)
      .set("Content-Type", "application/json; charset=latin1")
      .send("{}"),
  encoding: (http) =>
    request(http)
      .post(plan)
      .set(auth)
      .set("Content-Type", "application/json")
      .set("Content-Encoding", "x-unknown")
      .send("{}"),
  corruptEncoding: (http) =>
    request(http)
      .post(plan)
      .set(auth)
      .set("Content-Type", "application/json")
      .set("Content-Encoding", "br")
      .send("{}"),
  notJson: (http) =>
    request(http).post(plan).set(auth).set("Content-Type", "text/plain").send("hello"),
  notObject: (http) =>
    request(http).post(plan).set(auth).set("Content-Type", "application/json").send("[1]"),
  unauthorized: (http) => request(http).get("/v1/testnet/account/G"),
  unknownRoute: (http) => request(http).get("/no/such/route").set(auth),
  unexpected: (http) => request(http).get("/v1/config/exchange-registry"),
};

let app: INestApplication;
let http: ReturnType<INestApplication["getHttpServer"]>;
const throwing = spyOn(exchangeRegistry, "servedRegistry");

beforeAll(async () => {
  process.env.API_KEYS = `test=${KEY}`;
  throwing.mockImplementation(() => {
    throw new Error("unexpected");
  });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication({ bodyParser: false });
  configureApp(app, new JsonLogger(() => undefined));
  await app.init();
  http = app.getHttpServer();
});

afterAll(async () => {
  throwing.mockRestore();
  await app.close();
});

function withoutRequestId(body: { error: Record<string, unknown> }): unknown {
  const error = { ...body.error };
  delete error.requestId;
  return { error };
}

async function limiterAnswer(blocked: boolean): Promise<{ status: number; body: unknown }> {
  const consume = spyOn(RateLimiter.prototype, "consume");
  if (blocked) {
    consume.mockResolvedValue({
      limit: 1,
      remaining: 0,
      resetSeconds: 60,
      blocked: true,
      retryAfterSeconds: 60,
    });
  } else {
    consume.mockRejectedValue(new Error("store down"));
  }
  try {
    const res = await request(http).get("/v1/testnet/account/G").set(auth);
    return { status: res.status, body: withoutRequestId(res.body) };
  } finally {
    consume.mockRestore();
  }
}

async function recordAll(): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [name, call] of Object.entries(CASES)) {
    const res = await call(http);
    out[name] = { status: res.status, body: withoutRequestId(res.body) };
  }
  out.rateLimited = await limiterAnswer(true);
  out.limiterFailed = await limiterAnswer(false);
  return out;
}

test("the English envelopes are byte-identical to the recording made before localization", async () => {
  const recorded = await recordAll();
  if (process.env.RECORD_I18N_RESPONSE_GOLDEN === "1") {
    writeFileSync(GOLDEN, `${JSON.stringify(recorded, null, 2)}\n`);
  }
  expect(JSON.stringify(recorded)).toBe(JSON.stringify(JSON.parse(readFileSync(GOLDEN, "utf8"))));
});
