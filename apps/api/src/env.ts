import { config } from "dotenv";

export const BUNDLED_SECRETS: readonly string[] = [
  "API_KEYS",
  "ADMIN_API_TOKEN",
  "INTEGRATOR_AUTH_SECRET",
  "INTEGRATOR_WEB_AUTH_SIGNING_SEED",
  "LOG_HASH_KEY",
  "SOROSWAP_API_KEY",
  "STELLARINDEX_API_KEY",
  "MEDIATOR_SECRET_TESTNET",
  "FEE_ACCOUNT_SECRET_TESTNET",
];

/**
 * Spreads `API_RUNTIME_SECRETS`, a JSON object of string fields, over `process.env`, then removes
 * it. A variable that is already set keeps its value. Returns why the bundle was refused, or null.
 * The reason never quotes the bundle: a JSON parse error would, so it is not passed on.
 */
export function unpackRuntimeSecrets(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.API_RUNTIME_SECRETS;
  if (raw === undefined) return null;
  delete env.API_RUNTIME_SECRETS;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "API_RUNTIME_SECRETS is not valid JSON.";
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return "API_RUNTIME_SECRETS must be a JSON object.";
  }

  const fields = Object.entries(parsed);
  for (const [index, [name, value]] of fields.entries()) {
    if (!BUNDLED_SECRETS.includes(name)) {
      return `API_RUNTIME_SECRETS field ${index + 1} is not one of ${BUNDLED_SECRETS.join(", ")}.`;
    }
    if (typeof value !== "string") return `API_RUNTIME_SECRETS field ${name} must be a string.`;
  }
  for (const [name, value] of fields) {
    if (env[name] === undefined) env[name] = value as string;
  }
  return null;
}

/**
 * Loads `.env.local` then `.env` into `process.env`, before any other module
 * is imported. Mirrors @nestjs/config's own envFilePath precedence: earlier
 * files win, and a real shell/OS env var always wins over either file (dotenv
 * never overrides a key already present in process.env).
 *
 * Must be the very first import in main.ts - modules like config/networks.ts
 * read process.env in top-level const initializers, which run at import time,
 * before ConfigModule.forRoot()'s own dotenv side effect (app.module.ts) has
 * had a chance to run.
 */
export function loadEnvFiles(): void {
  config({ path: ".env.local", override: false, quiet: true });
  config({ path: ".env", override: false, quiet: true });
}

const bundleProblem = unpackRuntimeSecrets();
if (bundleProblem) {
  console.error(`Refusing to start: ${bundleProblem}`);
  process.exit(1);
}
loadEnvFiles();
