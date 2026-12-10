import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { StrKey } from "@stellar/stellar-sdk";
import { AppModule } from "@/app.module";
import { RateLimiter } from "@/auth/rate-limiter";
import { JsonLogger } from "@/common/json-logger";
import { configureApp } from "@/configure-app";
import * as exchangeRegistry from "@/lib/exchange-registry";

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

test("a route outside the plan refuses in the language the request asked for too", async () => {
  const res = await request(app.getHttpServer())
    .post("/v1/testnet/close/transactions")
    .set(auth)
    .set("Accept-Language", "es")
    .send({ source: "nope" });
  expect(res.status).toBe(400);
  expect(res.body.error).toMatchObject({
    code: "invalid_source",
    message: "Se necesita una cuenta de origen válida (G...).",
  });
  expect(res.body.error.requestId).toBe(res.headers["x-request-id"]);
});

const plainPlan = (language: string) =>
  request(app.getHttpServer())
    .post("/v1/testnet/close/plan")
    .set(auth)
    .set("Accept-Language", language);

/** Every envelope answered before, around or instead of a controller, and its Spanish. */
const ENVELOPES: Record<string, { call: (language: string) => request.Test; es: string }> = {
  invalidJson: {
    call: (l) => plainPlan(l).set("Content-Type", "application/json").send("{not json"),
    es: "El cuerpo de la solicitud debe ser JSON válido.",
  },
  tooLarge: {
    call: (l) =>
      plainPlan(l)
        .set("Content-Type", "application/json")
        .send(JSON.stringify({ pad: "x".repeat(200 * 1024) })),
    es: "El cuerpo de la solicitud debe tener como máximo 100kb.",
  },
  charset: {
    call: (l) => plainPlan(l).set("Content-Type", "application/json; charset=latin1").send("{}"),
    es: "El cuerpo de la solicitud debe ser JSON codificado en UTF-8.",
  },
  encoding: {
    call: (l) =>
      plainPlan(l)
        .set("Content-Type", "application/json")
        .set("Content-Encoding", "x-unknown")
        .send("{}"),
    es: "El cuerpo de la solicitud no debe usar una codificación de contenido.",
  },
  corruptEncoding: {
    call: (l) =>
      plainPlan(l).set("Content-Type", "application/json").set("Content-Encoding", "br").send("{}"),
    es: "La solicitud no es válida.",
  },
  notJson: {
    call: (l) => plainPlan(l).set("Content-Type", "text/plain").send("hello"),
    es: "El cuerpo de la solicitud debe ser JSON (Content-Type: application/json).",
  },
  notObject: {
    call: (l) => plainPlan(l).set("Content-Type", "application/json").send("[1]"),
    es: "El cuerpo de la solicitud debe ser un objeto JSON.",
  },
  unauthorized: {
    call: (l) =>
      request(app.getHttpServer()).get("/v1/testnet/account/G").set("Accept-Language", l),
    es: "Se necesita una API key válida.",
  },
  invalidNetwork: {
    call: (l) =>
      request(app.getHttpServer())
        .get(`/v1/nope/account/${"G".padEnd(56, "A")}`)
        .set(auth)
        .set("Accept-Language", l),
    es: "La red no es válida.",
  },
  unknownRoute: {
    call: (l) =>
      request(app.getHttpServer()).get("/no/such/route").set(auth).set("Accept-Language", l),
    es: "No existe esta ruta.",
  },
  unexpected: {
    call: (l) =>
      request(app.getHttpServer()).get("/v1/config/exchange-registry").set("Accept-Language", l),
    es: "Algo salió mal. Vuelve a intentarlo.",
  },
};

describe("every envelope answered outside a controller", () => {
  for (const [name, { call, es }] of Object.entries(ENVELOPES)) {
    test(`${name}: Spanish, with the English status, code, request id and Vary`, async () => {
      const throwing = spyOn(exchangeRegistry, "servedRegistry").mockImplementation(() => {
        throw new Error("unexpected");
      });
      try {
        const english = await call("en");
        const spanish = await call("es");
        expect(spanish.status).toBe(english.status);
        expect(spanish.body.error.code).toBe(english.body.error.code);
        expect(spanish.body.error.message).toBe(es);
        expect(spanish.body.error.requestId).toBe(spanish.headers["x-request-id"]);
        expect(spanish.headers["vary"]).toBe("Accept-Language");
        expect(spanish.body.error.message).not.toContain("/no/such/route");
      } finally {
        throwing.mockRestore();
      }
    });
  }

  for (const blocked of [true, false]) {
    test(`the rate limiter's ${blocked ? "429" : "500"} is Spanish too`, async () => {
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
        const res = await request(app.getHttpServer())
          .get("/v1/testnet/account/G")
          .set(auth)
          .set("Accept-Language", "es");
        expect(res.status).toBe(blocked ? 429 : 500);
        expect(res.body.error).toMatchObject({
          code: blocked ? "rate_limited" : "internal_error",
          message: blocked
            ? "Hiciste demasiadas solicitudes. Espera un momento y vuelve a intentarlo."
            : "Algo salió mal. Vuelve a intentarlo.",
          requestId: res.headers["x-request-id"],
        });
        expect(res.headers["vary"]).toBe("Accept-Language");
      } finally {
        consume.mockRestore();
      }
    });
  }
});

test("the integrator's sign-in challenge is the same signed text in every language", async () => {
  const saved = {
    secret: process.env.INTEGRATOR_AUTH_SECRET,
    project: process.env.FIRESTORE_PROJECT_ID,
  };
  process.env.INTEGRATOR_AUTH_SECRET = "e2e-locale-challenge-secret-0123456789abcdef";
  process.env.FIRESTORE_PROJECT_ID = "test-project";
  const address = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 4));
  const shape = new RegExp(
    `^LumenWipe API keys sign-in\\nAddress: ${address}\\nIssued: \\d+\\nNonce: [\\w-]+\\.[\\w-]+$`
  );
  try {
    for (const language of ["es", "en"]) {
      const res = await request(app.getHttpServer())
        .post("/v1/integrator/auth/challenge")
        .set("Accept-Language", language)
        .send({ address });
      expect(res.status).toBe(200);
      expect(res.body.message).toMatch(shape);
    }
  } finally {
    for (const [name, value] of [
      ["INTEGRATOR_AUTH_SECRET", saved.secret],
      ["FIRESTORE_PROJECT_ID", saved.project],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
