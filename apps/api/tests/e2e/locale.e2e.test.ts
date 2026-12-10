import { afterAll, beforeAll, expect, test } from "bun:test";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AppModule } from "@/app.module";
import { JsonLogger } from "@/common/json-logger";
import { configureApp } from "@/configure-app";

const KEY = "e2e_locale_key";
const auth = { Authorization: `Bearer ${KEY}` };

let app: INestApplication;

beforeAll(async () => {
  process.env.API_KEYS = `test=${KEY}`;
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication({ bodyParser: false });
  configureApp(app, new JsonLogger(() => undefined));
  await app.init();
});

afterAll(async () => {
  await app.close();
});

const plan = (language?: string) => {
  const req = request(app.getHttpServer()).post("/v1/testnet/close/plan").set(auth);
  return (language ? req.set("Accept-Language", language) : req).send({ source: "nope" });
};

test("a plan route refuses in the language the request asked for, the code unchanged", async () => {
  const spanish = await plan("es-CO,en;q=0.5");
  expect(spanish.status).toBe(400);
  expect(spanish.body.error).toMatchObject({
    code: "invalid_source",
    message: "Se necesita una cuenta de origen válida (G...).",
  });
  expect(spanish.headers["vary"]).toBe("Accept-Language");
});

test("without the header, or with an unsupported one, the refusal stays English", async () => {
  for (const language of [undefined, "fr", "es;q=2"]) {
    const res = await plan(language);
    expect(res.body.error).toMatchObject({
      code: "invalid_source",
      message: "A valid source account (G...) is required.",
    });
  }
});

test("a route outside the plan keeps its refusal English", async () => {
  const res = await request(app.getHttpServer())
    .post("/v1/testnet/close/transactions")
    .set(auth)
    .set("Accept-Language", "es")
    .send({ source: "nope" });
  expect(res.body.error).toMatchObject({
    code: "invalid_source",
    message: "A valid source account (G...) is required.",
  });
});
