import type { Network } from "@lumenwipe/types";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface RetryOptions {
  /** Total attempts including the first. Values below 2 disable retrying. */
  attempts: number;
  /** Base delay for exponential backoff when the response has no `Retry-After`. */
  baseDelayMs: number;
}

export interface RequestOptions {
  /** Aborts the request. Rejects with `LumenWipeAbortError`, distinct from a timeout. */
  signal?: AbortSignal;
  /**
   * The language the API words its text in for this call, sent as `Accept-Language`, such as
   * `"es"` or `"es-CO"`. The API answers in English or Spanish, and in English for anything it does
   * not support. Omitted, no `Accept-Language` is sent and the API answers in English.
   */
  locale?: string;
}

export interface LumenWipeClientOptions {
  /** Base URL of the LumenWipe API, e.g. `https://api.lumenwipe.com`. */
  baseUrl: string;
  /** Integrator API key, sent as `Authorization: Bearer <apiKey>`. */
  apiKey: string;
  /** Default network for calls that omit it. Defaults to `"testnet"`, with a one-time notice. */
  network?: Network;
  /** Custom fetch (for environments without a global `fetch`, or for testing). */
  fetch?: FetchLike;
  /**
   * Per-request timeout in milliseconds. Defaults to 45000, longer than the API's 40-second request
   * deadline. `0`/`Infinity` disables it.
   */
  timeout?: number;
  /** Opt-in retries. Off by default; never applied to `submit`, `mediatorSign` or `healthDeep`. */
  retry?: RetryOptions;
  /** Receives one-time notices (plaintext `baseUrl`, defaulted network). Defaults to `console.warn`. */
  logger?: (message: string) => void;
}

export interface LumenWipeIntegratorClientOptions {
  /** Base URL of the LumenWipe API, e.g. `https://api.lumenwipe.com`. */
  baseUrl: string;
  /** Custom fetch (for environments without a global `fetch`, or for testing). */
  fetch?: FetchLike;
  /**
   * Per-request timeout in milliseconds. Defaults to 45000, longer than the API's 40-second request
   * deadline. `0`/`Infinity` disables it.
   */
  timeout?: number;
  /** Opt-in retries. Off by default; never applied to creating, revoking or rotating a key. */
  retry?: RetryOptions;
  /** Receives one-time notices (plaintext `baseUrl`). Defaults to `console.warn`. */
  logger?: (message: string) => void;
}
