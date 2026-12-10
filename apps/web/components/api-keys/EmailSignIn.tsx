"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactElement } from "react";
import type { AuthState, PollarClient } from "@pollar/core";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";
import { useLocale } from "@/lib/i18n/locale-context";
import { API_KEYS, type EmailSignInProblem } from "@/lib/i18n/messages/app/api-keys";

/** The part of Pollar's client the email sign-in drives. */
export type EmailCodeClient = Pick<
  PollarClient,
  "onAuthStateChange" | "login" | "verifyEmailCode" | "cancelLogin"
>;

export interface EmailSignInProps {
  client: EmailCodeClient;
  disabled: boolean;
}

export const CODE_LENGTH = 6;
export const RESEND_SECONDS = 30;

type Stage = "email" | "code";
type Progress = "sending" | "verifying" | null;

const SENDING_STEPS = new Set<AuthState["step"]>(["creating_session", "sending_email"]);
const VERIFYING_STEPS = new Set<AuthState["step"]>(["verifying_email_code", "authenticating"]);
const CODE_ERRORS: Partial<Record<string, EmailSignInProblem>> = {
  EMAIL_CODE_INVALID: "invalid",
  EMAIL_CODE_EXPIRED: "expired",
  EMAIL_VERIFY_FAILED: "verify",
};

/** Email and one-time-code sign-in, drawn here and driven through Pollar's client. */
export default function EmailSignIn({ client, disabled }: EmailSignInProps): ReactElement {
  const T = API_KEYS[useLocale()].email;
  const active = useRef(false);
  const [stage, setStage] = useState<Stage>("email");
  const [progress, setProgress] = useState<Progress>(null);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [problem, setProblem] = useState<EmailSignInProblem | null>(null);
  const error = problem && T.problems[problem];
  const [cooldown, setCooldown] = useState(0);

  useEffect(() => {
    function follow(state: AuthState): void {
      if (SENDING_STEPS.has(state.step)) return setProgress("sending");
      if (VERIFYING_STEPS.has(state.step)) return setProgress("verifying");
      setProgress(null);
      if (state.step === "entering_code") {
        setStage("code");
        setCode("");
        setProblem(null);
        setCooldown(RESEND_SECONDS);
      } else if (state.step === "error") {
        const codeError = CODE_ERRORS[state.errorCode];
        if (codeError && state.previousStep === "verifying_email_code") {
          setProblem(codeError);
        } else {
          setStage("email");
          setProblem(
            state.errorCode === "EMAIL_SEND_FAILED" || state.errorCode === "SESSION_CREATE_FAILED"
              ? "send"
              : "other"
          );
        }
      } else if (state.step === "authenticated") {
        active.current = false;
        setEmail("");
        setCode("");
      } else if (state.step !== "entering_email") {
        // Idle after a cancel, or another sign-in took over.
        active.current = false;
        setStage("email");
      }
    }

    return client.onAuthStateChange((state) => {
      if (active.current) follow(state);
    });
  }, [client]);

  useEffect(() => {
    if (cooldown <= 0) return undefined;
    const timer = setTimeout(() => setCooldown((left) => left - 1), 1_000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  const send = (): void => {
    setProblem(null);
    active.current = true;
    client.login({ provider: "email", email: email.trim() });
  };

  const submitEmail = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (disabled || progress || !email.trim()) return;
    send();
  };

  const submitCode = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (disabled || progress || code.length !== CODE_LENGTH) return;
    setProblem(null);
    client.verifyEmailCode(code);
  };

  const useAnotherEmail = (): void => {
    active.current = false;
    client.cancelLogin();
    setStage("email");
    setCode("");
    setProblem(null);
    setCooldown(0);
  };

  if (stage === "code") {
    return (
      <form noValidate className="space-y-3" onSubmit={submitCode}>
        <Field
          label={T.code}
          helper={T.codeHelper(CODE_LENGTH, email.trim())}
          error={error ?? undefined}
        >
          <Input
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={CODE_LENGTH}
            value={code}
            onChange={(event) =>
              setCode(event.target.value.replace(/\D/g, "").slice(0, CODE_LENGTH))
            }
          />
        </Field>
        <div className="flex flex-wrap gap-3">
          <Button
            type="submit"
            variant="secondary"
            loading={progress === "verifying"}
            disabled={disabled || progress !== null || code.length !== CODE_LENGTH}
          >
            {progress === "verifying" ? T.checking : T.verify}
          </Button>
          <Button
            type="button"
            variant="ghost"
            loading={progress === "sending"}
            disabled={disabled || progress !== null || cooldown > 0}
            onClick={send}
          >
            {cooldown > 0 ? T.resendIn(cooldown) : T.resend}
          </Button>
          <Button type="button" variant="ghost" disabled={disabled} onClick={useAnotherEmail}>
            {T.otherEmail}
          </Button>
        </div>
      </form>
    );
  }

  return (
    <form noValidate className="space-y-3" onSubmit={submitEmail}>
      <Field label={T.email} helper={T.emailHelper} error={error ?? undefined}>
        <Input
          type="email"
          autoComplete="email"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
      </Field>
      <Button
        type="submit"
        variant="secondary"
        loading={progress === "sending"}
        disabled={disabled || progress !== null || !email.trim()}
      >
        {progress === "sending" ? T.sending : T.continue}
      </Button>
    </form>
  );
}
