"use client";

import { useCallback, useEffect, useRef, useState, type ComponentType } from "react";
import { Wallet } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { Card, CardBody } from "@/components/ui/card";
import { CopyButton } from "@/components/ui/copy-button";
import { Spinner } from "@/components/ui/spinner";
import type { Network } from "@/config/networks";
import { toUserMessage } from "@/lib/utils/user-error";
import { ensureWalletKitInitialized, selectedWalletId } from "@/lib/wallet-kit/client";
import {
  IntegratorRequestError,
  createContractSession,
  createKey,
  createSession,
  endSession,
  getSession,
  listKeys,
  requestChallenge,
  requestContractChallenge,
  revokeKey,
  rotateKey,
  type ContractChallenge,
  type CreateKeyRequest,
  type KeyList,
  type Session,
} from "@/lib/integrator/client";
import {
  MESSAGE_SIGNING_WALLETS,
  WalletSignInError,
  isContractAddress,
  messageSigningSupport,
  normalizeSignature,
  signChallenge,
  verifySignedMessage,
  walletName,
  walletNetworkPassphrase,
} from "@/lib/integrator/wallet-sign-in";
import { signWithWallet } from "@/lib/integrator/contract-sign-in";
import ContractSignIn from "./ContractSignIn";
import CreateKeyForm, { type CreateKeyFailure, type CreateOutcome } from "./CreateKeyForm";
import KeyRow from "./KeyRow";
import type { PollarAccount, PollarSignInProps } from "./PollarSignIn";
import { useLocale } from "@/lib/i18n/locale-context";
import type { Locale } from "@/lib/i18n/locale";
import { noticeText, type Notice as ErrorNotice } from "@/lib/i18n/notice";
import {
  API_KEYS,
  type SessionAnnouncement,
  type SignInProblem,
} from "@/lib/i18n/messages/app/api-keys";

export const API_DOCS_URL = "https://docs.lumenwipe.com/api-reference/introduction";
export const SDK_DOCS_URL = "https://docs.lumenwipe.com/sdk/overview";
export const QUICKSTART_URL = `${SDK_DOCS_URL}#quickstart`;
/** The API's defaults, as the API reference states them. */
export const MAX_ACTIVE_KEYS = 5;
export const SESSION_MINUTES = 30;
export const DEFAULT_KEY_RATE_LIMIT = { requests: 120, windowSeconds: 60 } as const;

/** The kit's network for this page. A wallet that reports its own network signs the message on
 *  that one instead; the signature is the same either way. */
const KIT_NETWORK: Network = "mainnet";

const ERROR_ID = "api-keys-error";

type View = "restoring" | "signed-out" | "signed-in";
type Busy = "wallet" | "pollar" | "keys" | "signout" | null;
type Notice =
  | { kind: "contract_account"; address: string; network: Network }
  | { kind: "unsupported_wallet"; walletId: string | null }
  | { kind: "not_configured" }
  | null;

export interface ApiKeysPanelProps {
  /** Google, GitHub and email sign-in, present only when Pollar is configured. */
  pollar?: ComponentType<PollarSignInProps>;
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

/** The create errors the form shows next to the field they are about. */
const CREATE_ERRORS: Record<string, CreateKeyFailure> = {
  invalid_label: { field: "label", problem: "label" },
  invalid_networks: { field: "networks", problem: "networks" },
  key_limit_reached: { field: "form", problem: "limit" },
};

/** An error the panel shows: a refused wallet signature it words, or one already worded. */
type PanelError = { signIn: SignInProblem } | { shown: ErrorNotice };

export default function ApiKeysPanel({ pollar: PollarSlot }: ApiKeysPanelProps) {
  const [view, setView] = useState<View>("restoring");
  const [session, setSession] = useState<Session | null>(null);
  const [list, setList] = useState<KeyList | null>(null);
  const [revealed, setRevealed] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const locale = useLocale();
  const copy = API_KEYS[locale];
  const T = copy.panel;
  const wallets = T.wallets(MESSAGE_SIGNING_WALLETS);
  const [error, setError] = useState<PanelError | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [announcement, setAnnouncement] = useState<SessionAnnouncement | null>(null);
  const [focusSignIn, setFocusSignIn] = useState(false);
  const signInRef = useRef<HTMLButtonElement>(null);
  const revealedRef = useRef<HTMLHeadingElement>(null);
  const pollarLogout = useRef<(() => Promise<void> | void) | null>(null);
  const signedInWithPollar = useRef(false);

  const endLocally = useCallback((why: SessionAnnouncement) => {
    setView("signed-out");
    setSession(null);
    setList(null);
    setConfirming(null);
    setAnnouncement(why);
    setFocusSignIn(true);
  }, []);

  const guarded = useCallback(
    async (kind: Exclude<Busy, null>, action: () => Promise<void>) => {
      setBusy(kind);
      setError(null);
      try {
        await action();
      } catch (e) {
        const signingIn = kind === "wallet" || kind === "pollar";
        if (e instanceof IntegratorRequestError) {
          if (e.code === "integrator_api_not_configured") setNotice({ kind: "not_configured" });
          else if (e.status === 401 && !signingIn) endLocally("sessionEnded");
          else setError({ shown: e.notice });
        } else if (e instanceof WalletSignInError) {
          if (e.reason === "unsupported_wallet") {
            setNotice({ kind: "unsupported_wallet", walletId: e.walletId });
          } else setError({ signIn: e.reason });
        } else {
          setError({ shown: toUserMessage(e, kind === "wallet" ? "wallet" : "generic") });
        }
      } finally {
        setBusy(null);
      }
    },
    [endLocally]
  );

  useEffect(() => {
    let cancelled = false;
    getSession().then(
      (restored) => {
        if (cancelled) return;
        setSession(restored);
        setView("signed-in");
      },
      (e: unknown) => {
        if (cancelled) return;
        if (e instanceof IntegratorRequestError && e.code === "integrator_api_not_configured") {
          setNotice({ kind: "not_configured" });
        }
        setView("signed-out");
      }
    );
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (view !== "signed-in" || list) return;
    void guarded("keys", async () => setList(await listKeys()));
  }, [view, list, guarded]);

  useEffect(() => {
    if (view !== "signed-in" || !session) return undefined;
    const timer = setTimeout(
      () => endLocally("sessionEnded"),
      Math.max(Date.parse(session.expiresAt) - Date.now(), 0)
    );
    return () => clearTimeout(timer);
  }, [view, session, endLocally]);

  useEffect(() => {
    if (!focusSignIn || view !== "signed-out") return;
    signInRef.current?.focus();
    setFocusSignIn(false);
  }, [focusSignIn, view]);

  useEffect(() => {
    if (revealed) revealedRef.current?.focus();
  }, [revealed]);

  const finishSignIn = useCallback(async (address: string, message: string, signature: string) => {
    const started = await createSession(address, message, signature);
    setNotice(null);
    setSession(started);
    setList(null);
    setView("signed-in");
    setAnnouncement("signedIn");
  }, []);

  const finishContractSignIn = useCallback(
    async (network: Network, address: string, authorizationEntries: string) => {
      const started = await createContractSession(network, address, authorizationEntries);
      setNotice(null);
      setSession(started);
      setList(null);
      setView("signed-in");
      setAnnouncement("signedIn");
    },
    []
  );

  /**
   * Tries a signer that offers to sign the contract account's entry, and on any refusal other
   * than a server that is not set up, shows the steps to sign it by hand instead.
   */
  const signInAsContract = useCallback(
    async (address: string, sign: (challenge: ContractChallenge) => Promise<string>) => {
      try {
        const challenge = await requestContractChallenge(KIT_NETWORK, address);
        await finishContractSignIn(KIT_NETWORK, address, await sign(challenge));
      } catch (e) {
        if (e instanceof IntegratorRequestError && e.code === "integrator_api_not_configured") {
          throw e;
        }
        setNotice({ kind: "contract_account", address, network: KIT_NETWORK });
      }
    },
    [finishContractSignIn]
  );

  const signInWithWallet = () =>
    guarded("wallet", async () => {
      setNotice(null);
      const kit = await ensureWalletKitInitialized(KIT_NETWORK);
      const { address } = await kit.authModal();
      const walletId = selectedWalletId(kit);
      if (isContractAddress(address)) {
        await signInAsContract(address, (challenge) => signWithWallet(kit, challenge, address));
        signedInWithPollar.current = false;
        return;
      }
      if (messageSigningSupport(walletId) === "no") {
        throw new WalletSignInError("unsupported_wallet", walletId);
      }
      const { message } = await requestChallenge(address);
      const passphrase = await walletNetworkPassphrase(kit);
      const signature = await signChallenge(kit, walletId, address, message, passphrase);
      await finishSignIn(address, message, signature);
      signedInWithPollar.current = false;
    });

  const onPollarAccount = useCallback(
    (account: PollarAccount) =>
      void guarded("pollar", async () => {
        setNotice(null);
        if (account.smart || isContractAddress(account.address)) {
          await signInAsContract(account.address, (challenge) =>
            account.signContractChallenge(challenge)
          );
          signedInWithPollar.current = true;
          return;
        }
        const { message } = await requestChallenge(account.address);
        const signature = normalizeSignature(await account.sign(message));
        if (!signature || !verifySignedMessage(account.address, message, signature)) {
          throw new WalletSignInError("bad_signature");
        }
        await finishSignIn(account.address, message, signature);
        signedInWithPollar.current = true;
      }),
    [guarded, finishSignIn, signInAsContract]
  );

  const onPollarLogoutChange = useCallback((logout: (() => Promise<void> | void) | null) => {
    pollarLogout.current = logout;
  }, []);

  const signOut = () =>
    guarded("signout", async () => {
      await endSession();
      // The wallet kit stays connected: its remembered wallet is shared with the close flow, which
      // may be running in another tab.
      if (signedInWithPollar.current) {
        try {
          await pollarLogout.current?.();
        } catch {
          // The key session is already gone; Pollar's own sign-in grants nothing here without a
          // new signature.
        }
      }
      signedInWithPollar.current = false;
      endLocally("signedOut");
    });

  const onCreate = async (request: CreateKeyRequest): Promise<CreateOutcome> => {
    let outcome: CreateOutcome = null;
    await guarded("keys", async () => {
      try {
        const created = await createKey(request);
        outcome = "created";
        setRevealed(created.key);
      } catch (e) {
        const code = e instanceof IntegratorRequestError ? e.code : null;
        if (!code || !Object.hasOwn(CREATE_ERRORS, code)) throw e;
        outcome = CREATE_ERRORS[code];
      }
      setList(await listKeys());
    });
    return outcome;
  };

  const onRotate = (id: string) =>
    guarded("keys", async () => {
      const created = await rotateKey(id);
      setRevealed(created.key);
      setConfirming(null);
      setList(await listKeys());
    });

  const onRevoke = (id: string) =>
    guarded("keys", async () => {
      await revokeKey(id);
      setConfirming(null);
      setList(await listKeys());
    });

  const describedBy = error ? ERROR_ID : undefined;
  const signingIn = busy === "wallet" || busy === "pollar";
  const active = list?.keys.filter((k) => !k.revokedAt) ?? [];
  const revokedCount = (list?.keys.length ?? 0) - active.length;

  return (
    <div className="space-y-5">
      <p role="status" className="sr-only">
        {announcement ? T.announce[announcement] : ""}
      </p>

      {notice?.kind === "not_configured" && (
        <Callout tone="warning" title={T.unavailableTitle}>
          {T.unavailableLead}{" "}
          <a className="underline" href={API_DOCS_URL}>
            {copy.page.apiReference}
          </a>{" "}
          {T.unavailableOr}{" "}
          <a className="underline" href={SDK_DOCS_URL}>
            {copy.page.sdkOverview}
          </a>
          {copy.page.end}
        </Callout>
      )}

      {error && (
        <Callout tone="danger" id={ERROR_ID}>
          {"signIn" in error ? T.signIn[error.signIn] : noticeText(error.shown, locale)}
        </Callout>
      )}

      {revealed && (
        <Card tone="success">
          <CardBody>
            <h2 ref={revealedRef} tabIndex={-1} className="text-sm font-semibold text-white">
              {T.revealed}
            </h2>
            <div className="mt-3 flex items-start gap-2">
              <code
                translate="no"
                className="mkt-mono block min-w-0 flex-1 break-all rounded-control bg-black/30 p-3 text-xs text-white/90"
              >
                {revealed}
              </code>
              <CopyButton value={revealed} label={T.apiKey} visibleFeedback />
            </div>
            <Button variant="secondary" className="mt-3" onClick={() => setRevealed(null)}>
              {T.saved}
            </Button>
          </CardBody>
        </Card>
      )}

      {view === "restoring" && (
        <p className="flex items-center gap-2 text-sm text-white/60">
          <Spinner label={T.restoring} />
          <span aria-hidden="true">{`${T.restoring}...`}</span>
        </p>
      )}

      {view === "signed-out" && (
        <Card>
          <CardBody className="space-y-4">
            <div>
              <h2 className="text-lg font-semibold text-white">{T.signInTitle}</h2>
              <p className="mt-1 text-sm text-white/65">{T.signInBody}</p>
            </div>
            <Button
              ref={signInRef}
              icon={<Wallet aria-hidden="true" className="h-4 w-4" />}
              loading={busy === "wallet"}
              disabled={signingIn}
              aria-describedby={describedBy}
              onClick={() => void signInWithWallet()}
            >
              {busy === "wallet" ? T.waiting : T.signInWallet}
            </Button>

            {notice?.kind === "unsupported_wallet" && (
              <Callout tone="warning" title={T.unsupportedTitle(walletName(notice.walletId))}>
                {T.unsupported(walletName(notice.walletId), wallets, Boolean(PollarSlot))}
              </Callout>
            )}

            {notice?.kind === "contract_account" && (
              <Callout tone="warning" title={T.contractTitle}>
                {T.contract(wallets, Boolean(PollarSlot))}
              </Callout>
            )}

            <details
              key={notice?.kind === "contract_account" ? notice.address : "contract"}
              open={notice?.kind === "contract_account" ? true : undefined}
              className="rounded-control border border-line p-3"
            >
              <summary className="cursor-pointer text-sm font-medium text-white">
                {T.contractSummary}
              </summary>
              <div className="mt-3 space-y-3">
                <p className="text-sm text-white/65">{T.contractBody}</p>
                <ContractSignIn
                  disabled={signingIn}
                  initial={
                    notice?.kind === "contract_account"
                      ? { address: notice.address, network: notice.network }
                      : null
                  }
                  onSignIn={async (network, address, entries) => {
                    await finishContractSignIn(network, address, entries);
                    signedInWithPollar.current = false;
                  }}
                />
              </div>
            </details>

            {!PollarSlot && <Callout announce={false}>{T.noAccounts(wallets)}</Callout>}
            {busy === "pollar" && (
              <p className="flex items-center gap-2 text-sm text-white/60">
                <Spinner label={T.verifying} />
                <span aria-hidden="true">{`${T.verifying}...`}</span>
              </p>
            )}
          </CardBody>
        </Card>
      )}

      {PollarSlot && (
        <PollarSlot
          signedIn={view !== "signed-out"}
          disabled={signingIn}
          onAccount={onPollarAccount}
          onLogoutChange={onPollarLogoutChange}
        />
      )}

      {view === "signed-in" && session && (
        <Card>
          <CardBody className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-fg-muted">
              <div className="min-w-0">
                <p className="mkt-mono truncate">{T.signedInAs(session.address)}</p>
                <p>
                  {T.sessionEnds}{" "}
                  <time dateTime={session.expiresAt}>{formatTime(session.expiresAt)}</time>
                </p>
              </div>
              <Button
                variant="secondary"
                size="sm"
                loading={busy === "signout"}
                aria-describedby={describedBy}
                onClick={() => void signOut()}
              >
                {T.signOut}
              </Button>
            </div>

            {!list ? (
              <p className="flex items-center gap-2 text-sm text-white/60">
                <Spinner label={T.loading} />
                <span aria-hidden="true">{`${T.loading}...`}</span>
              </p>
            ) : (
              <div>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-lg font-semibold text-white">{T.keys}</h2>
                    {list.usage && (
                      <p className="mt-1 text-xs text-fg-muted">
                        {T.usage(list.usage.today, list.usage.last30Days)}
                      </p>
                    )}
                  </div>
                </div>

                <CreateKeyForm
                  busy={busy !== null}
                  loading={busy === "keys"}
                  atLimit={active.length >= MAX_ACTIVE_KEYS}
                  maxKeys={MAX_ACTIVE_KEYS}
                  describedBy={describedBy}
                  onCreate={onCreate}
                />

                {active.length === 0 ? (
                  <p className="mt-6 text-sm text-white/60">{T.noKeys}</p>
                ) : (
                  <>
                    <p className="mt-6 text-xs text-fg-subtle">{T.lastUsedNote}</p>
                    <ul className="mt-2 divide-y divide-white/6">
                      {active.map((key) => (
                        <KeyRow
                          key={key.id}
                          record={key}
                          busy={busy !== null}
                          confirming={confirming === key.id}
                          onAskConfirm={() => setConfirming(key.id)}
                          onCancel={() => setConfirming(null)}
                          onRotate={() => void onRotate(key.id)}
                          onRevoke={() => void onRevoke(key.id)}
                        />
                      ))}
                    </ul>
                  </>
                )}
                {revokedCount > 0 && (
                  <p className="mt-4 text-xs text-fg-subtle">{T.retired(revokedCount)}</p>
                )}
              </div>
            )}
          </CardBody>
        </Card>
      )}

      <HowKeysWork locale={locale} />
    </div>
  );
}

function HowKeysWork({ locale }: { locale: Locale }) {
  const copy = API_KEYS[locale];
  const T = copy.how;
  return (
    <section aria-labelledby="how-keys-work" className="rounded-card border border-edge/10 p-5">
      <h2 id="how-keys-work" className="text-base font-semibold text-white">
        {T.title}
      </h2>
      <ul className="mt-3 list-disc space-y-1.5 pl-5 text-sm text-white/70">
        <li>{T.limit(MAX_ACTIVE_KEYS)}</li>
        <li>{T.session(SESSION_MINUTES)}</li>
        <li>{T.contract}</li>
        <li>{T.rate(DEFAULT_KEY_RATE_LIMIT.requests, DEFAULT_KEY_RATE_LIMIT.windowSeconds)}</li>
        <li>{T.shownOnce}</li>
      </ul>
      <p className="mt-4 text-sm text-white/70">
        {T.nextLead}{" "}
        <a className="underline" href={QUICKSTART_URL}>
          {copy.page.quickstart}
        </a>
        {T.nextOr}{" "}
        <a className="underline" href={API_DOCS_URL}>
          {copy.page.apiReference}
        </a>{" "}
        {T.nextAnd}{" "}
        <a className="underline" href={SDK_DOCS_URL}>
          {copy.page.sdkOverview}
        </a>
        {copy.page.end}
      </p>
    </section>
  );
}
