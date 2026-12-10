import { afterAll, beforeAll, expect, test } from "bun:test";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Keypair } from "@stellar/stellar-sdk";
import request from "supertest";
import { AppModule } from "@/app.module";
import { JsonLogger } from "@/common/json-logger";
import { configureApp } from "@/configure-app";

const KEY = "e2e_locale_relay_key";
const auth = { Authorization: `Bearer ${KEY}` };
const SAVED = {
  fee: process.env.FEE_ACCOUNT_SECRET_TESTNET,
  mediator: process.env.MEDIATOR_SECRET_TESTNET,
};

let app: INestApplication;

beforeAll(async () => {
  process.env.API_KEYS = `test=${KEY}`;
  process.env.FEE_ACCOUNT_SECRET_TESTNET = Keypair.random().secret();
  delete process.env.MEDIATOR_SECRET_TESTNET;
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication({ bodyParser: false });
  configureApp(app, new JsonLogger(() => undefined));
  await app.init();
});

afterAll(async () => {
  await app.close();
  for (const [name, value] of [
    ["FEE_ACCOUNT_SECRET_TESTNET", SAVED.fee],
    ["MEDIATOR_SECRET_TESTNET", SAVED.mediator],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const post = (path: string, language: string | undefined, body: object) => {
  const req = request(app.getHttpServer()).post(path).set(auth);
  return (language ? req.set("Accept-Language", language) : req).send(body);
};

async function expectSpanish(path: string, body: object, english: string, spanish: string) {
  const en = await post(path, undefined, body);
  const es = await post(path, "es", body);
  expect(es.status).toBe(en.status);
  expect(es.body.error.code).toBe(en.body.error.code);
  expect(en.body.error.message).toBe(english);
  expect(es.body.error.message).toBe(spanish);
  expect(es.body.error.requestId).toBe(es.headers["x-request-id"]);
  expect(es.headers["vary"]).toBe("Accept-Language");
}

test("the relay co-signature refuses in Spanish, with the same status and code", async () => {
  await expectSpanish(
    "/v1/testnet/mediator/sign",
    { transaction: "not xdr" },
    "Exchange (mediator) flow is not configured on this server.",
    "El flujo de exchange (relay account) no está configurado en este servidor."
  );
});

test("the fee sponsor refuses in Spanish, with the same status and code", async () => {
  await expectSpanish(
    "/v1/testnet/fee-bump/sponsor",
    { transaction: "not xdr" },
    "Invalid transaction XDR",
    "El XDR de la transacción no es válido"
  );
});

test("the relay check refuses an invalid address in Spanish, with the same status and code", async () => {
  const get = (language?: string) => {
    const req = request(app.getHttpServer()).get("/v1/testnet/mediator/check/nope").set(auth);
    return language ? req.set("Accept-Language", language) : req;
  };
  const en = await get();
  const es = await get("es");
  expect(en.status).toBe(400);
  expect(es.status).toBe(400);
  expect(en.body.error).toMatchObject({ code: "invalid_address", message: "Invalid address" });
  expect(es.body.error).toMatchObject({
    code: "invalid_address",
    message: "La dirección no es válida",
  });
  expect(es.body.error.requestId).toBe(es.headers["x-request-id"]);
  expect(es.headers["vary"]).toBe("Accept-Language");
});
