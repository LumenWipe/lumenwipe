import type {
  CreateIntegratorKeyRequest,
  IntegratorContractChallengeResponse,
  IntegratorKeyList,
  IntegratorKeyListEntry,
  IntegratorKeyRecord,
  IntegratorKeyUsage,
  IntegratorOwnerUsage,
  IssuedIntegratorKey,
} from "@lumenwipe/types";
import type { Network } from "@/config/networks";
import { appLocaleHeaders } from "@/lib/i18n/app-locale";
import type { Notice } from "@/lib/i18n/notice";

/** The API's own shapes, so the page and the SDK read the same fields. */
export type KeyRecord = IntegratorKeyRecord;
export type KeyListEntry = IntegratorKeyListEntry;
export type KeyUsage = IntegratorKeyUsage;
export type Usage = IntegratorOwnerUsage;
export type KeyList = IntegratorKeyList;
export type CreatedKey = IssuedIntegratorKey;
export type CreateKeyRequest = CreateIntegratorKeyRequest;
export type ContractChallenge = IntegratorContractChallengeResponse;

/** The signed-in wallet. The session token itself lives in an httpOnly cookie and never reaches
 *  this code. */
export interface Session {
  address: string;
  expiresAt: string;
}

/** The answers the web's own relay gives before the API is reached, worded in the reader's
 *  language. Anything else the API words itself, in the language the tab asked for. */
const RELAY_NOTICES: Readonly<Record<string, Notice>> = {
  unauthorized: { key: "keysSessionEnded" },
  api_unavailable: { key: "unavailable" },
  upstream_error: { key: "unavailable" },
};

const GENERIC: Notice = { key: "fallback", params: { context: "generic" } };

export class IntegratorRequestError extends Error {
  constructor(
    /** What the page shows for it. */
    readonly notice: Notice,
    readonly status: number,
    readonly code: string | null = null
  ) {
    super(`Integrator request failed (${status}${code ? ` ${code}` : ""})`);
  }
}

function noticeFrom(payload: unknown, status: number, code: string | null): Notice {
  if (code !== null && code in RELAY_NOTICES) return RELAY_NOTICES[code]!;
  if (typeof payload === "object" && payload !== null && "error" in payload) {
    const error = (payload as { error: unknown }).error;
    if (typeof error === "string") return { text: error };
    if (typeof error === "object" && error !== null && "message" in error) {
      const message = (error as { message: unknown }).message;
      if (typeof message === "string") return { text: message };
    }
  }
  return status === 401 ? { key: "keysSessionEnded" } : GENERIC;
}

function codeFrom(payload: unknown): string | null {
  const error = (payload as { error?: { code?: unknown } } | null)?.error;
  return typeof error === "object" && error !== null && typeof error.code === "string"
    ? error.code
    : null;
}

async function request<T>(path: string, init: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/integrator/${path}`, {
      ...init,
      headers: { "Content-Type": "application/json", ...appLocaleHeaders() },
      credentials: "same-origin",
      cache: "no-store",
    });
  } catch {
    throw new IntegratorRequestError({ key: "unreachable" }, 0);
  }
  if (res.status === 204) return undefined as T;
  const payload: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const code = codeFrom(payload);
    throw new IntegratorRequestError(noticeFrom(payload, res.status, code), res.status, code);
  }
  return payload as T;
}

export function requestChallenge(address: string): Promise<{ message: string }> {
  return request("auth/challenge", { method: "POST", body: JSON.stringify({ address }) });
}

export function createSession(
  address: string,
  message: string,
  signature: string
): Promise<Session> {
  return request("auth/session", {
    method: "POST",
    body: JSON.stringify({ address, message, signature }),
  });
}

export function requestContractChallenge(
  network: Network,
  address: string
): Promise<ContractChallenge> {
  return request(`auth/contract/${network}/challenge`, {
    method: "POST",
    body: JSON.stringify({ address }),
  });
}

export function createContractSession(
  network: Network,
  address: string,
  authorizationEntries: string
): Promise<Session> {
  return request(`auth/contract/${network}/session`, {
    method: "POST",
    body: JSON.stringify({ address, authorizationEntries }),
  });
}

/** The session this browser holds, restored from its cookie; rejects with 401 when there is none. */
export function getSession(): Promise<Session> {
  return request("auth/session", { method: "GET" });
}

export function endSession(): Promise<void> {
  return request("auth/session", { method: "DELETE" });
}

export function listKeys(): Promise<KeyList> {
  return request("keys", { method: "GET" });
}

/** An omitted label or scope is left out of the body: no label, every network. */
export function createKey(options: CreateKeyRequest = {}): Promise<CreatedKey> {
  return request("keys", { method: "POST", body: JSON.stringify(options) });
}

export function revokeKey(id: string): Promise<{ status: string }> {
  return request(`keys/${encodeURIComponent(id)}/revoke`, { method: "POST" });
}

export function rotateKey(id: string): Promise<CreatedKey> {
  return request(`keys/${encodeURIComponent(id)}/rotate`, { method: "POST" });
}
