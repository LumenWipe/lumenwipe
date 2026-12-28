import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import path from "node:path";
import ts from "typescript";
import { Keypair, StrKey, hash } from "@stellar/stellar-sdk";
import type { DecisionPoint } from "@lumenwipe/sdk";
import { buildDemolishDecisions, planAnswers } from "@/lib/demolish";
import {
  buildBatchSdkSnippet,
  buildSdkSnippet,
  codeLiteral,
  SdkSnippetInputError,
  snippetInputFromExpectation,
  type SdkBatchSnippetInput,
  type SdkSnippetInput,
  type SnippetClose,
} from "@/lib/sdk-snippet";
import { handleSdkSnippet } from "@/lib/route-handlers";
import { resolvePlan, EXCHANGE_STAND_IN, type ScenarioSelection } from "@/lib/scenarios";
import { PHOENIX, PLAYGROUND_TOKEN } from "@/lib/scenarios/pinned";
import type { NewSessionData } from "@/lib/session-store";
import { expectationFromSession, sharedExpectation } from "@/lib/verify";
import { affected } from "../../../../scripts/ci-affected.mjs";
import { LWPHX_DECISION } from "./phoenix-fixtures";
import { memoryStore, newSessionData } from "./session-fixtures";

// The snippet is held to the SDK's public entry and to @lumenwipe/verify's public types by the
// TypeScript compiler, so a method, a field or a hook shape the packages do not have fails here.

const ROOT = path.resolve(import.meta.dir, "../../../..");
const at = (...parts: string[]): string => path.join(ROOT, ...parts);
const SNIPPET_DIR = at("apps/playground/tests/unit/.sdk-snippet");

const OPTIONS: ts.CompilerOptions = {
  strict: true,
  noEmit: true,
  noUnusedLocals: true,
  noUnusedParameters: true,
  skipLibCheck: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  lib: ["lib.es2022.d.ts"],
  types: ["node"],
  resolveJsonModule: true,
  esModuleInterop: true,
  paths: {
    "@lumenwipe/sdk": [at("packages/sdk/src/index.ts")],
    "@lumenwipe/types": [at("packages/types/src/index.ts")],
    "@lumenwipe/verify": [at("packages/verify/src/index.ts")],
    // The aliases the web modules behind the verifier's facade import through.
    "@/*": [at("apps/web/*")],
    "@registry/*": [at("apps/api/src/config/*")],
  },
};

/** Every compiler diagnostic for each snippet, type-checked together in one program. */
function diagnostics(snippets: readonly string[]): string[][] {
  const files = new Map(snippets.map((text, i) => [path.join(SNIPPET_DIR, `case-${i}.ts`), text]));
  const host = ts.createCompilerHost(OPTIONS);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, language, ...rest) => {
    const text = files.get(name);
    return text === undefined
      ? getSourceFile(name, language, ...rest)
      : ts.createSourceFile(name, text, language);
  };
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (name) => files.has(name) || fileExists(name);
  const readFile = host.readFile.bind(host);
  host.readFile = (name) => files.get(name) ?? readFile(name);
  const program = ts.createProgram([...files.keys()], OPTIONS, host);
  // The public entries themselves must resolve cleanly, or a broken import would type the snippet
  // against `any` and let anything through.
  for (const entry of ["packages/sdk/src/index.ts", "packages/verify/src/index.ts"]) {
    const source = program.getSourceFile(at(entry));
    if (!source) throw new Error(`${entry} is not in the program`);
    const own = ts.getPreEmitDiagnostics(program, source).map(explain);
    if (own.length > 0) throw new Error(`${entry} does not type-check:\n${own.join("\n")}`);
  }
  return [...files.keys()].map((name) =>
    ts.getPreEmitDiagnostics(program, program.getSourceFile(name)).map(explain)
  );
}

function explain(d: ts.Diagnostic): string {
  const message = ts.flattenDiagnosticMessageText(d.messageText, "\n");
  if (!d.file || d.start === undefined) return message;
  const { line } = d.file.getLineAndCharacterOfPosition(d.start);
  return `line ${line + 1}: ${message}`;
}

const account = (): string => Keypair.random().publicKey();
const balanceId = (): string => `00000000${randomBytes(32).toString("hex")}`;
const STRKEY_SECRET = /S[A-Z2-7]{55}/;

function close(overrides: Partial<SnippetClose> = {}): SnippetClose {
  return {
    source: account(),
    destination: { kind: "account", address: account() },
    decisions: [],
    signers: [],
    sponsored: false,
    ...overrides,
  };
}

const plain: SdkSnippetInput = { network: "testnet", close: close() };
const exchange: SdkSnippetInput = {
  network: "testnet",
  close: close({
    destination: {
      kind: "exchange",
      address: account(),
      memo: "8411204470115328731",
      memoType: "id",
    },
    decisions: [{ kind: "return_to_issuer", asset: { code: "LWDEMO", issuer: account() } }],
  }),
};
const withDecisions: SdkSnippetInput = {
  network: "testnet",
  close: close({
    sponsored: true,
    decisions: [
      { kind: "return_to_issuer", asset: { code: "LWDEMO", issuer: account() } },
      {
        kind: "convert_to_xlm",
        asset: { code: "LWCOIN", issuer: account() },
        minAmountOut: "4950000",
      },
      {
        kind: "transfer",
        asset: { code: "LWGEM", issuer: account() },
        to: account(),
        amount: "25",
      },
      { kind: "claim", balanceId: balanceId(), addTrustline: { code: "GIFT", issuer: account() } },
      { kind: "claim", balanceId: balanceId(), addTrustline: null },
      { kind: "forfeit", balanceId: balanceId() },
    ],
  }),
};

const cosignerKeys = [Keypair.random(), Keypair.random()];
const preimage = randomBytes(32);
const hashX = StrKey.encodeSha256Hash(hash(preimage));
const preAuth = StrKey.encodePreAuthTx(randomBytes(32));
const multisig: SdkSnippetInput = {
  network: "testnet",
  close: close({
    signers: [
      ...cosignerKeys.map((k) => ({ type: "ed25519_public_key" as const, key: k.publicKey() })),
      { type: "hash_x", key: hashX },
      { type: "preauth_tx", key: preAuth },
    ],
  }),
};

const masterAndHashX: SdkSnippetInput = {
  network: "testnet",
  close: close({ signers: [{ type: "hash_x", key: hashX }] }),
};

describe("the generated snippet", () => {
  test("type-checks against the SDK and verifier public types, with no diagnostic", () => {
    const snippets = [plain, exchange, withDecisions, multisig, masterAndHashX].map(
      buildSdkSnippet
    );
    expect(diagnostics(snippets)).toEqual([[], [], [], [], []]);
  });

  test("a multi-signature close signs with each co-signer from its own variable until the weight is met", () => {
    const text = buildSdkSnippet(multisig);
    cosignerKeys.forEach((k, i) => {
      expect(text).toContain(
        `key: "${k.publicKey()}",\n    secret: process.env["LUMENWIPE_COSIGNER_${i + 1}_SECRET"],`
      );
    });
    expect(text).toContain("const keys = [signer, ...cosigners];");
    expect(text).toContain("if (weight >= required || keyWeight === 0) continue;");
    expect(text).toContain("live = round.sourceAccount ?? (await client.getAccount(source));");
    expect(text).toContain("if (keypair.publicKey() !== key) throw new Error(");
    expect(text).toContain(
      "// The account's pre-authorized transaction signer needs no signature."
    );
    for (const secret of [...cosignerKeys.map((k) => k.secret()), preimage.toString("hex")]) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toMatch(STRKEY_SECRET);
    expect(buildSdkSnippet(plain)).not.toContain("LUMENWIPE_COSIGNER");
  });

  test("a hash(x) signer signs with its preimage from its own variable, after the keys", () => {
    const text = buildSdkSnippet(masterAndHashX);
    expect(text).toContain(`key: ${JSON.stringify(hashX)}`);
    expect(text).toContain(`preimage: process.env["LUMENWIPE_HASHX_PREIMAGE_1"]`);
    const keys = text.indexOf("tx.sign(key);");
    const hashXSign = text.indexOf('tx.signHashX(Buffer.from(preimage, "hex"));');
    expect(keys).toBeGreaterThan(0);
    expect(hashXSign).toBeGreaterThan(keys);
    expect(text).toContain("if (!preimage || weight >= required || keyWeight === 0) continue;");
    expect(text).toContain("const keys = [signer];");
    expect(text).not.toContain(preimage.toString("hex"));
    expect(buildSdkSnippet(plain)).not.toContain("signHashX");
  });

  test("calls the client, then closePlan, then runClose with a verify and a sign hook", () => {
    const text = buildSdkSnippet(plain);
    const order = ["new LumenWipeClient(", "client.closePlan(", "await runClose({"];
    const positions = order.map((call) => text.indexOf(call));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(text).toContain("verifyCloseTransaction({");
    expect(text).toContain("sign: async (_tx, xdr) => {");
  });

  test("names the API key and the signing secret as environment variables only", () => {
    const text = buildSdkSnippet(withDecisions);
    expect(text).toContain("process.env.LUMENWIPE_API_KEY");
    expect(text).toContain("process.env.LUMENWIPE_SIGNING_SECRET");
    expect(text).not.toMatch(STRKEY_SECRET);
  });

  test("an exchange close carries its memo to the API and to the verifier", () => {
    const text = buildSdkSnippet(exchange);
    const memo = '"8411204470115328731"';
    expect(text).toContain(`memo: ${memo},\n      memoType: "id",\n    }),`);
    expect(text).toContain(`memo: ${memo},\n        memoType: "id",`);
    expect(text).toContain("client.mediatorSign(xdr)");
    expect(text).not.toContain("i_control_this_address");
  });

  test("a close to an account carries no memo, and acknowledges the destination", () => {
    const text = buildSdkSnippet(plain);
    expect(text).toContain("memo: null,");
    expect(text).not.toContain('memoType: "id"');
    expect(text).toContain(`id: "destination:${plain.close.destination.address}"`);
    expect(text).not.toContain("mediatorSign");
  });

  test("a forfeited balance's blocker is the only one the snippet closes past", () => {
    expect(buildSdkSnippet(withDecisions)).toContain(
      'plan.blockers.filter((b) => b.code !== "claimable_balance_forfeited")'
    );
    expect(buildSdkSnippet(plain)).toContain("const { blockers } = plan;");
  });
});

describe("every value is escaped into the code", () => {
  const HOSTILE = "x\"; process.exit(1); //</script>\u2028\u2029<!--'`${y}\\";

  test("a hostile value stays one string literal, holds no raw unsafe character, and type-checks", () => {
    const literal = codeLiteral(HOSTILE);
    expect(literal).not.toMatch(/[<>/\u2028\u2029]/);
    const source = ts.createSourceFile(
      "hostile.ts",
      `export const x = ${literal};\n`,
      ts.ScriptTarget.ES2022
    );
    expect(source.statements).toHaveLength(1);
    const [statement] = source.statements;
    if (!statement || !ts.isVariableStatement(statement)) throw new Error("not a declaration");
    const initializer = statement.declarationList.declarations[0]?.initializer;
    expect(initializer && ts.isStringLiteral(initializer) ? initializer.text : null).toBe(HOSTILE);
    expect(
      diagnostics([`${buildSdkSnippet(plain)}export const hostile: string = ${literal};\n`])
    ).toEqual([[]]);
  });

  test("a hostile memo or balance id never reaches the snippet", () => {
    const hostile = [
      close({
        destination: { kind: "exchange", address: account(), memo: HOSTILE, memoType: "id" },
      }),
      close({ decisions: [{ kind: "forfeit", balanceId: HOSTILE }] }),
      close({ decisions: [{ kind: "claim", balanceId: HOSTILE, addTrustline: null }] }),
    ];
    for (const c of hostile) {
      expect(() => buildSdkSnippet({ network: "testnet", close: c })).toThrow(SdkSnippetInputError);
    }
  });
});

describe("the snippet input", () => {
  const secret = (): string => Keypair.random().secret();

  test("a secret key passed as an address is refused", () => {
    const issuer = secret();
    const cases: SdkSnippetInput[] = [
      { network: "testnet", close: close({ source: secret() }) },
      { network: "testnet", close: close({ destination: { kind: "account", address: secret() } }) },
      {
        network: "testnet",
        close: close({ signers: [{ type: "ed25519_public_key", key: secret() }] }),
      },
      {
        network: "testnet",
        close: close({
          decisions: [{ kind: "return_to_issuer", asset: { code: "LWDEMO", issuer } }],
        }),
      },
      {
        network: "testnet",
        close: close({
          decisions: [
            {
              kind: "transfer",
              asset: { code: "LWGEM", issuer: account() },
              to: secret(),
              amount: "1",
            },
          ],
        }),
      },
    ];
    for (const input of cases) {
      expect(() => buildSdkSnippet(input)).toThrow(SdkSnippetInputError);
    }
  });

  test("anything that would not print as a plain literal is refused", () => {
    const bad = [
      close({
        destination: { kind: "exchange", address: account(), memo: '1"; x', memoType: "id" },
      }),
      close({
        destination: {
          kind: "exchange",
          address: account(),
          memo: "18446744073709551616",
          memoType: "id",
        },
      }),
      close({ decisions: [{ kind: "forfeit", balanceId: "not-a-balance" }] }),
      close({
        decisions: [{ kind: "return_to_issuer", asset: { code: "A B", issuer: account() } }],
      }),
      close({
        decisions: [
          {
            kind: "convert_to_xlm",
            asset: { code: "LWCOIN", issuer: account() },
            minAmountOut: "0",
          },
        ],
      }),
    ];
    for (const c of bad) {
      expect(() => buildSdkSnippet({ network: "testnet", close: c })).toThrow(SdkSnippetInputError);
    }
  });
});

describe("a playground session's snippet", () => {
  const SELECTION: ScenarioSelection = resolvePlan({
    scenarios: [
      { id: "lwdemo-holding", params: {} },
      { id: "dispositions", params: { lwcoin: 1, lwgem: 2 } },
      { id: "claimable-balances", params: { add_trustline: 1, time_gated: 1 } },
      { id: "exchange-close", params: {} },
    ],
  }).selection;
  const ENCRYPTED = () => `enc:${randomBytes(24).toString("base64")}`;

  function sessionData(): { data: NewSessionData; sink: string; issuer: string } {
    const ephemeralIssuers = resolvePlan(SELECTION).ephemeralAssets.map((assetCode) => ({
      assetCode,
      publicKey: account(),
      encSecret: ENCRYPTED(),
    }));
    const issuerOf = (code: string): string =>
      ephemeralIssuers.find((e) => e.assetCode === code)!.publicKey;
    return {
      sink: account(),
      issuer: account(),
      data: {
        ...newSessionData(),
        demoPublic: account(),
        encDemoSecret: ENCRYPTED(),
        ephemeralIssuers,
        selection: SELECTION,
        transferRecipient: { publicKey: account(), encSecret: ENCRYPTED() },
        claimableBalances: [
          { id: balanceId(), asset: `BONUS:${issuerOf("BONUS")}`, intent: "claim" },
          {
            id: balanceId(),
            asset: `GIFT:${issuerOf("GIFT")}`,
            intent: "add_trustline_then_claim",
          },
          { id: balanceId(), asset: "native", intent: "forfeit" },
        ],
        exchange: { destination: EXCHANGE_STAND_IN.address, memo: "4242424242", memoType: "id" },
      },
    };
  }

  test("answers what the session's demolish answers, and compiles", () => {
    const { data, sink, issuer } = sessionData();
    const expected = expectationFromSession(data, sink, issuer, null);
    const input = snippetInputFromExpectation(expected);
    const text = buildSdkSnippet(input);

    expect(input.close.source).toBe(data.demoPublic);
    expect(input.close.destination).toEqual({
      kind: "exchange",
      address: EXCHANGE_STAND_IN.address,
      memo: "4242424242",
      memoType: "id",
    });
    for (const conversion of expected.conversions) {
      expect(text).toContain(
        `"${conversion.asset}": {\n            minAmountOut: "${conversion.minAmountOut}",`
      );
    }
    for (const transfer of expected.transfers) {
      expect(text).toContain(`destination: "${transfer.destination}"`);
    }
    for (const claim of data.claimableBalances) {
      expect(text).toContain(`id: "claim:${claim.id}"`);
    }
    const gift = data.claimableBalances.find((b) => b.intent === "add_trustline_then_claim")!;
    expect(text).toContain(`claimTrustlineAssets: [${JSON.stringify(gift.asset)}],`);
    expect(diagnostics([text])).toEqual([[]]);
  });

  test("holds no secret and nothing from the session's encrypted fields", () => {
    const { data, sink, issuer } = sessionData();
    const text = buildSdkSnippet(
      snippetInputFromExpectation(expectationFromSession(data, sink, issuer, null))
    );
    const encrypted = [
      data.encDemoSecret,
      ...data.ephemeralIssuers.map((e) => e.encSecret),
      data.transferRecipient!.encSecret,
    ];
    for (const value of encrypted) expect(text).not.toContain(value);
    expect(text).not.toMatch(STRKEY_SECRET);
  });

  test("a multi-signature session names its recorded signers, compiles, and holds no signer secret", () => {
    const cosigners = [Keypair.random(), Keypair.random()];
    const data: NewSessionData = {
      ...newSessionData(),
      demoPublic: account(),
      encDemoSecret: ENCRYPTED(),
      selection: resolvePlan({ scenarios: [{ id: "multisig", params: { variant: 0 } }] }).selection,
      recordedSigners: cosigners.map((k) => ({
        type: "ed25519_public_key" as const,
        key: k.publicKey(),
        weight: 1,
        encSecret: ENCRYPTED(),
      })),
    };
    const input = snippetInputFromExpectation(
      expectationFromSession(data, account(), account(), null)
    );
    const text = buildSdkSnippet(input);
    expect(input.close.signers).toEqual(
      cosigners.map((k) => ({ type: "ed25519_public_key", key: k.publicKey() }))
    );
    cosigners.forEach((k, i) => {
      expect(text).toContain(
        `key: "${k.publicKey()}",\n    secret: process.env["LUMENWIPE_COSIGNER_${i + 1}_SECRET"],`
      );
    });
    const secrets = [
      ...cosigners.map((k) => k.secret()),
      data.encDemoSecret,
      ...data.recordedSigners.map((sg) => sg.encSecret!),
    ];
    for (const value of secrets) expect(text).not.toContain(value);
    expect(diagnostics([text])).toEqual([[]]);
  });

  test("a master-plus-hash(x) session signs with the preimage variable, compiles, and holds no preimage", () => {
    const sessionPreimage = randomBytes(32);
    const key = StrKey.encodeSha256Hash(hash(sessionPreimage));
    const data: NewSessionData = {
      ...newSessionData(),
      demoPublic: account(),
      encDemoSecret: ENCRYPTED(),
      selection: resolvePlan({ scenarios: [{ id: "multisig", params: { variant: 1 } }] }).selection,
      recordedSigners: [{ type: "hash_x", key, weight: 1, encSecret: ENCRYPTED() }],
    };
    const text = buildSdkSnippet(
      snippetInputFromExpectation(expectationFromSession(data, account(), account(), null))
    );
    expect(text).toContain(`preimage: process.env["LUMENWIPE_HASHX_PREIMAGE_1"]`);
    expect(text).toContain(`key: ${JSON.stringify(key)}`);
    for (const value of [sessionPreimage.toString("hex"), data.recordedSigners[0]!.encSecret!]) {
      expect(text).not.toContain(value);
    }
    expect(diagnostics([text])).toEqual([[]]);
  });

  test("the route serves it for a stored session, and is not configured without the accounts", async () => {
    const store = memoryStore();
    const { data, sink, issuer } = sessionData();
    const session = await store.createSession(data);

    const res = await handleSdkSnippet(session.id, {
      store,
      publicAccounts: () => ({ sink, issuer }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { snippet: string };
    expect(body.snippet).toBe(
      buildSdkSnippet(snippetInputFromExpectation(expectationFromSession(data, sink, issuer, null)))
    );

    const unconfigured = await handleSdkSnippet(session.id, { store, publicAccounts: () => null });
    expect(unconfigured.status).toBe(503);
  });
});

/** A literal the snippet prints (strings, arrays and objects of them) as its value. */
function literalValue(node: ts.Expression): unknown {
  if (ts.isStringLiteral(node)) return node.text;
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(literalValue);
  if (ts.isObjectLiteralExpression(node)) {
    return Object.fromEntries(
      node.properties.map((p) => {
        if (
          !ts.isPropertyAssignment(p) ||
          !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))
        ) {
          throw new Error("not a plain property");
        }
        return [p.name.text, literalValue(p.initializer)];
      })
    );
  }
  throw new Error(`not a literal: ${ts.SyntaxKind[node.kind]}`);
}

/** The value the snippet gives `name`, as a variable or an object property. */
function printed(text: string, name: string): unknown {
  const source = ts.createSourceFile("snippet.ts", text, ts.ScriptTarget.ES2022);
  let found: ts.Expression | undefined;
  const visit = (node: ts.Node): void => {
    if (
      (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name
    ) {
      found = node.initializer;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!found) throw new Error(`the snippet gives no ${name}`);
  return literalValue(found);
}

describe("a session's Soroban tokens in its snippet", () => {
  const tokenPoint = (contract: string): DecisionPoint =>
    ({
      id: `token:${contract}`,
      type: "asset_disposition",
      subject: { kind: "soroban_token", contract },
      options: [{ id: "transfer_to_account" }, { id: "acknowledge_residue" }],
      default: "transfer_to_account",
      required: true,
    }) as DecisionPoint;

  const sessions: [string, ScenarioSelection["scenarios"], DecisionPoint[]][] = [
    [
      "sends the playground token back",
      [{ id: "soroban-token", params: { disposition: 0 } }],
      [tokenPoint(PLAYGROUND_TOKEN.contract)],
    ],
    [
      "leaves the playground token as residue",
      [{ id: "soroban-token", params: { disposition: 1 } }],
      [tokenPoint(PLAYGROUND_TOKEN.contract)],
    ],
    [
      "leaves the Phoenix LWPHX as residue",
      [{ id: "phoenix-lp", params: { variant: 0 } }],
      [LWPHX_DECISION],
    ],
    ["holds no token", [], []],
  ];

  for (const [label, scenarios, points] of sessions) {
    test(`a session that ${label} prints the answers and token transfers its close uses, and compiles`, () => {
      const selection = resolvePlan({
        scenarios: [{ id: "lwdemo-holding", params: {} }, ...scenarios],
      }).selection;
      const expected = expectationFromSession(
        {
          demoPublic: account(),
          ephemeralIssuers: resolvePlan(selection).ephemeralAssets.map((assetCode) => ({
            assetCode,
            publicKey: account(),
            encSecret: "enc:fixture",
          })),
          recordedSigners: [],
          selection,
          transferRecipient: null,
          helperAccounts: [],
          claimableBalances: [],
        },
        account(),
        account(),
        null
      );
      const text = buildSdkSnippet(snippetInputFromExpectation(expected));
      const isToken = (a: { id: string }): boolean => a.id.startsWith("token:");

      const decisions = printed(text, "decisions") as { id: string }[];
      const demolished = buildDemolishDecisions(points, expected);
      expect(demolished.unanswerable).toEqual([]);
      expect(decisions.filter(isToken)).toEqual(demolished.answers.filter(isToken));
      const answered = new Set(decisions.map((d) => d.id));
      for (const { id } of planAnswers(expected).filter(isToken)) expect(answered).toContain(id);

      expect(printed(text, "tokenTransfers")).toEqual(sharedExpectation(expected).tokenTransfers);
      expect(diagnostics([text])).toEqual([[]]);
    });
  }

  test("a token answer that would not print as a plain literal is refused", () => {
    const hostile = 'C"; process.exit(1); //</script>';
    const bad = [
      close({ decisions: [{ kind: "token_residue", contract: hostile }] }),
      close({ decisions: [{ kind: "token_residue", contract: account() }] }),
      close({
        decisions: [
          { kind: "token_transfer", contract: PHOENIX.tokenA, to: account(), amount: "1.5" },
        ],
      }),
      close({
        decisions: [
          {
            kind: "token_transfer",
            contract: PHOENIX.tokenA,
            to: Keypair.random().secret(),
            amount: "1",
          },
        ],
      }),
    ];
    for (const c of bad) {
      expect(() => buildSdkSnippet({ network: "testnet", close: c })).toThrow(SdkSnippetInputError);
    }
  });
});

describe("a batch's snippet", () => {
  const sinkAddress = account();
  const into = (overrides: Partial<SnippetClose> = {}): SnippetClose =>
    close({ destination: { kind: "account", address: sinkAddress }, ...overrides });
  const batchCosigners = [Keypair.random(), Keypair.random()];
  const batch: SdkBatchSnippetInput = {
    network: "testnet",
    closes: [
      into({
        decisions: [{ kind: "return_to_issuer", asset: { code: "LWDEMO", issuer: account() } }],
      }),
      into({
        signers: batchCosigners.map((k) => ({
          type: "ed25519_public_key" as const,
          key: k.publicKey(),
        })),
      }),
      into({ signers: [{ type: "hash_x", key: hashX }] }),
    ],
  };

  test("type-checks against the SDK and verifier public types, with no diagnostic", () => {
    const two: SdkBatchSnippetInput = { network: "testnet", closes: batch.closes.slice(0, 2) };
    expect(diagnostics([buildBatchSdkSnippet(batch), buildBatchSdkSnippet(two)])).toEqual([[], []]);
  });

  test("plans every address with one batchPlan call into the shared destination", () => {
    const text = buildBatchSdkSnippet(batch);
    expect(text.match(/client\.batchPlan\(/g)).toHaveLength(1);
    expect(text).toContain(
      `const addresses = [\n${batch.closes.map((c) => `  "${c.source}",`).join("\n")}\n];`
    );
    expect(text).toContain(`client.batchPlan({ addresses, destination: "${sinkAddress}" })`);
    expect(text.match(/await runClose\(/g)).toHaveLength(3);
  });

  test("each account signs from its own variable, co-signers and preimages included", () => {
    const text = buildBatchSdkSnippet(batch);
    for (const n of [1, 2, 3]) {
      expect(text).toContain(
        `const signer = Keypair.fromSecret(process.env.LUMENWIPE_ACCOUNT_${n}_SIGNING_SECRET ?? "");`
      );
    }
    expect(text).not.toContain("LUMENWIPE_SIGNING_SECRET");
    batchCosigners.forEach((k, i) => {
      expect(text).toContain(
        `secret: process.env["LUMENWIPE_ACCOUNT_2_COSIGNER_${i + 1}_SECRET"],`
      );
      expect(text).toContain(k.publicKey());
    });
    expect(text).toContain(`preimage: process.env["LUMENWIPE_ACCOUNT_3_HASHX_PREIMAGE_1"]`);
  });

  test("a close that cannot run is reported, and the next account still runs", () => {
    const text = buildBatchSdkSnippet(batch);
    expect(text.match(/^try \{$/gm)).toHaveLength(3);
    expect(text).toContain("console.log(`Account 1 not closed: ${error instanceof Error");
  });

  test("holds no secret", () => {
    const text = buildBatchSdkSnippet(batch);
    expect(text).not.toMatch(STRKEY_SECRET);
    for (const k of batchCosigners) expect(text).not.toContain(k.secret());
    expect(text).not.toContain(preimage.toString("hex"));
  });

  test("refuses anything but two or three distinct accounts into one account destination", () => {
    const refused = (closes: SnippetClose[]): string => {
      try {
        buildBatchSdkSnippet({ network: "testnet", closes });
      } catch (err) {
        if (err instanceof SdkSnippetInputError) return err.field;
        throw err;
      }
      throw new Error("expected a refusal");
    };
    const [a, b] = batch.closes as [SnippetClose, SnippetClose];
    expect(refused([a])).toBe("batch size");
    expect(refused([a, b, into(), into()])).toBe("batch size");
    expect(refused([a, close()])).toBe("batch destination");
    expect(
      refused([
        a,
        into({
          destination: { kind: "exchange", address: sinkAddress, memo: "1", memoType: "id" },
        }),
      ])
    ).toBe("batch destination");
    expect(refused([a, { ...b, source: a.source }])).toBe("batch source");
    expect(refused([a, { ...b, source: Keypair.random().secret() }])).toBe("source");
  });
});

test("a change to any source the snippet is checked against makes CI run this suite", () => {
  const entries = [at("packages/sdk/src/index.ts"), at("packages/verify/src/index.ts")];
  const read = ts
    .createProgram(entries, OPTIONS)
    .getSourceFiles()
    .map((file) => path.relative(ROOT, file.fileName))
    .filter((file) => !file.startsWith("..") && !file.includes("node_modules"));
  expect(read).toContain("apps/web/lib/stellar/verify.ts");
  expect(read.filter((file) => !affected("playground", [file]).run)).toEqual([]);
});
