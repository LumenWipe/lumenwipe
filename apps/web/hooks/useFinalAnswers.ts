"use client";

import { useEffect, useEffectEvent, useRef } from "react";
import type { ClosePlanRequest, PlanResponse } from "@lumenwipe/sdk";
import type { Network } from "@/config/networks";
import { useEarlyAnswer } from "@/hooks/useEarlyAnswer";
import { retryOnceWhenBusy, type BusyRetryOptions, type BusyWaitHooks } from "@/lib/api/busy-retry";
import { fetchClosePlan } from "@/lib/api/close-client";
import type { Early } from "@/lib/api/early-answer";
import type { Locale } from "@/lib/i18n/locale";
import type { Notice } from "@/lib/i18n/notice";
import { destinationRefusal } from "@/lib/plan/destination-check";
import { goesOn } from "@/lib/plan/resolvable-blockers";

/** How long the page is left alone before it asks for what the press will need. */
export const FINAL_ASK_DELAY_MS = 250;

/** How long before the press it may have been asked for. */
export const FINAL_ANSWERS_MAX_AGE_MS = 30_000;

/** What the press that leads to the review asks the API for: whether the close may go to this
 *  destination, and the plan with every answer given. */
export interface FinalQuestions {
  network: Network;
  locale: Locale;
  destination: string;
  memo: string;
  plan: ClosePlanRequest;
}

/** The two answers, as one press waits for them. */
export interface FinalAnswers {
  /** Why the close may not go there, or null. To be heard before the plan. */
  refusal: Promise<Notice | null>;
  /** The plan of the answers as they are now, which the user may have changed since the press. */
  plan: (now: FinalQuestions) => Promise<Early<PlanResponse>>;
  /** Ends whatever is still on its way, or waiting out a busy answer. */
  end: () => void;
}

export interface FinalAnswersAhead {
  /** The pointer or the focus is on the button: what no longer counts is asked for again. */
  reach: () => void;
  /** Both answers, with those asked for ahead where they are for these very questions. */
  press: (asked: FinalQuestions, busy: BusyWaitHooks) => FinalAnswers;
}

const checkKey = ({ network, destination, memo }: FinalQuestions): string =>
  JSON.stringify([network, destination, memo]);

const planKey = ({ network, locale, plan }: FinalQuestions): string =>
  JSON.stringify([network, locale, plan]);

/**
 * Asks for what the press needs as soon as the page has everything to ask it with: `questions` is
 * null while it has not, and whatever was asked for until then is dropped. Nothing an early answer
 * says is shown before the press, which judges it as one it had asked for itself. What would stop
 * the press is asked for again when it was there before, since the user may have put it right.
 */
export function useFinalAnswers(questions: FinalQuestions | null): FinalAnswersAhead {
  const checks = useEarlyAnswer<Notice | null>(FINAL_ANSWERS_MAX_AGE_MS);
  const plans = useEarlyAnswer<PlanResponse>(FINAL_ANSWERS_MAX_AGE_MS);
  // A press that asks for itself is not asked ahead of.
  const pressed = useRef(false);

  function reach(): void {
    if (questions === null || pressed.current) return;
    const { network, locale, destination, memo, plan } = questions;
    checks.ask(checkKey(questions), (signal) =>
      destinationRefusal(network, destination, memo, signal)
    );
    plans.ask(planKey(questions), (signal) =>
      fetchClosePlan(plan, network, signal, undefined, locale)
    );
  }

  const askNow = useEffectEvent(reach);
  const key = questions === null ? null : JSON.stringify(questions);
  useEffect(() => {
    if (key === null) {
      checks.drop();
      plans.drop();
      return;
    }
    const timer = setTimeout(() => askNow(), FINAL_ASK_DELAY_MS);
    return () => clearTimeout(timer);
  }, [key, checks, plans]);

  function press(asked: FinalQuestions, busy: BusyWaitHooks): FinalAnswers {
    const { network, destination, memo } = asked;
    const over = new AbortController();
    pressed.current = true;
    const waits = (): BusyRetryOptions => ({
      signal: over.signal,
      stop: busy.stop,
      onWait: busy.reporter?.(),
    });
    // What was asked for ahead is the first try of each: a busy answer to it is waited out once.
    const refusal = retryOnceWhenBusy(async () => {
      const early = await checks.take(checkKey(asked), over.signal, (refused) => refused === null);
      return early ? early.value : destinationRefusal(network, destination, memo, over.signal);
    }, waits());
    const askPlan = async (now: FinalQuestions): Promise<Early<PlanResponse>> => ({
      askedAt: Date.now(),
      value: await fetchClosePlan(now.plan, now.network, over.signal, undefined, now.locale),
    });
    const planned = retryOnceWhenBusy(
      async () => (await plans.take(planKey(asked), over.signal, goesOn)) ?? askPlan(asked),
      waits()
    );
    // Nobody listens to the plan until the check has been heard, and a refusal ends it unheard.
    planned.catch(() => undefined);
    const plan = (now: FinalQuestions): Promise<Early<PlanResponse>> =>
      planKey(now) === planKey(asked) ? planned : retryOnceWhenBusy(() => askPlan(now), waits());
    const end = (): void => {
      pressed.current = false;
      over.abort();
    };
    return { refusal, plan, end };
  }

  return { reach, press };
}
