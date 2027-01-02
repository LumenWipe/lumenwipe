"use client";

import { useEffect, useState } from "react";
import { EarlyAnswer } from "@/lib/api/early-answer";

/** What the page on screen asks for before a press needs it. Leaving the page drops it. */
export function useEarlyAnswer<T>(countsForMs: number): EarlyAnswer<T> {
  const [early] = useState(() => new EarlyAnswer<T>(countsForMs));
  useEffect(() => () => early.leave(), [early]);
  return early;
}
