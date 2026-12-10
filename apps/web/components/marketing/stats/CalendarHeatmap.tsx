"use client";

import { formatDate } from "@/lib/i18n/format";
import { SITE_LOCALE } from "@/lib/i18n/locale";
import { STATS_PAGE } from "@/lib/i18n/messages/stats";
import { useState } from "react";
import type { FeedData, DailyActivity, MergeRecord } from "@/hooks/useFeed";
import { useNow } from "@/hooks/useNow";

const T = STATS_PAGE[SITE_LOCALE].heatmap;

const DAY_MS = 86_400_000;
/** A Monday, the weekday of the grid's first row. */
const A_MONDAY = Date.UTC(2024, 0, 1);
const LABELLED_ROWS = [0, 2, 4];

function weekdayLabel(row: number): string {
  return formatDate(SITE_LOCALE, A_MONDAY + row * DAY_MS, { weekday: "short", timeZone: "UTC" });
}

function countToLevel(count: number): 0 | 1 | 2 | 3 | 4 {
  if (count === 0) return 0;
  if (count === 1) return 1;
  if (count <= 3) return 2;
  if (count <= 6) return 3;
  return 4;
}

const LEVEL_BG: Record<0 | 1 | 2 | 3 | 4, string> = {
  0: "hsl(0 0% 100% / 0.06)",
  1: "hsl(var(--accent) / 0.50)",
  2: "hsl(var(--accent) / 0.68)",
  3: "hsl(var(--accent) / 0.84)",
  4: "hsl(var(--accent))",
};

interface Cell {
  date: string;
  count: number;
  level: 0 | 1 | 2 | 3 | 4;
}

function buildGrid(daily: DailyActivity[], now: number | null): Cell[][] {
  if (!daily.length || now === null) return [];

  const byDate = new Map<string, number>(daily.map((d) => [d.date, d.count]));

  const today = new Date(now);
  today.setUTCHours(0, 0, 0, 0);
  const todayMs = today.getTime();

  const start = new Date(todayMs - 363 * 86_400_000);
  const startDow = (start.getUTCDay() + 6) % 7;
  start.setUTCDate(start.getUTCDate() - startDow);

  const weeks: Cell[][] = [];
  const cursor = new Date(start);

  while (cursor.getTime() <= todayMs + 6 * 86_400_000) {
    const week: Cell[] = [];
    for (let d = 0; d < 7; d++) {
      const iso = cursor.toISOString().slice(0, 10);
      const count = cursor.getTime() > todayMs ? -1 : (byDate.get(iso) ?? 0);
      week.push({
        date: iso,
        count: count < 0 ? 0 : count,
        level: count < 0 ? 0 : countToLevel(count),
      });
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    weeks.push(week);
  }

  return weeks;
}

function getMonthLabels(weeks: Cell[][]): { label: string; col: number }[] {
  const labels: { label: string; col: number }[] = [];
  let lastMonth = -1;
  weeks.forEach((week, col) => {
    const month = new Date(week[0].date).getUTCMonth();
    if (month !== lastMonth) {
      labels.push({
        label: formatDate(SITE_LOCALE, week[0].date, { month: "short", timeZone: "UTC" }),
        col,
      });
      lastMonth = month;
    }
  });
  return labels;
}

interface HoveredCell {
  date: string;
  count: number;
  closes: MergeRecord[];
  col: number;
  row: number;
}

export default function CalendarHeatmap({ feed }: { feed: FeedData | null }) {
  const [hovered, setHovered] = useState<HoveredCell | null>(null);

  const now = useNow(feed);
  const daily = feed?.daily ?? [];
  const weeks = buildGrid(daily, now);
  const monthLabels = getMonthLabels(weeks);

  const closesByDate = new Map<string, MergeRecord[]>();
  feed?.recent.forEach((r) => {
    const date = r.timestamp.slice(0, 10);
    if (!closesByDate.has(date)) closesByDate.set(date, []);
    closesByDate.get(date)!.push(r);
  });

  const totalDays = daily.filter((d) => d.count > 0).length;
  const maxStreak = (() => {
    let streak = 0;
    let best = 0;
    for (const d of daily) {
      if (d.count > 0) {
        streak++;
        best = Math.max(best, streak);
      } else {
        streak = 0;
      }
    }
    return best;
  })();

  return (
    // onMouseLeave lives here, not on individual cells, so the cursor can travel
    // from an active cell to the detail panel without clearing the hover state.
    <div
      className="overflow-hidden rounded-2xl border border-white/8 bg-white/[0.02]"
      onMouseLeave={() => setHovered(null)}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-white/8 px-4 py-3">
        <span className="mkt-mono text-caption uppercase tracking-wide text-fg-muted">
          {T.title}
        </span>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {feed && (
            <>
              <span className="mkt-mono text-caption text-fg-subtle">
                {T.activeDays(totalDays)}
              </span>
              {maxStreak > 1 && (
                <span className="mkt-mono text-caption text-fg-subtle">{T.streak(maxStreak)}</span>
              )}
            </>
          )}
          <div className="flex items-center gap-1">
            <span className="mkt-mono text-caption text-fg-subtle">{T.less}</span>
            {([0, 1, 2, 3, 4] as const).map((l) => (
              <div
                key={l}
                className="h-2.5 w-2.5 rounded-[2px]"
                style={{ backgroundColor: LEVEL_BG[l] }}
              />
            ))}
            <span className="mkt-mono text-caption text-fg-subtle">{T.more}</span>
          </div>
        </div>
      </div>

      {/* Focusable so a keyboard user can scroll the weeks that overflow a narrow screen. */}
      <div
        role="region"
        aria-label={T.region}
        tabIndex={0}
        className="overflow-x-auto px-4 pb-4 pt-2 focus-visible:outline-offset-[-2px]"
      >
        <div className="relative" style={{ minWidth: weeks.length * 14 + 24 }}>
          {/* month labels */}
          <div className="mb-1 flex" style={{ paddingLeft: 24 }}>
            {monthLabels.map((m) => (
              <div
                key={m.label + m.col}
                className="mkt-mono text-caption text-fg-subtle"
                style={{ position: "absolute", left: 24 + m.col * 14 }}
              >
                {m.label}
              </div>
            ))}
          </div>

          <div className="mt-4 flex gap-0">
            {/* day labels */}
            <div className="mr-1.5 flex flex-col gap-[2px] pt-[1px]">
              {Array.from({ length: 7 }).map((_, i) => (
                <div
                  key={i}
                  className="mkt-mono text-caption text-fg-subtle"
                  style={{ height: 12, lineHeight: "12px" }}
                >
                  {LABELLED_ROWS.includes(i) ? weekdayLabel(i) : ""}
                </div>
              ))}
            </div>

            {/* grid */}
            <div className="flex gap-[2px]">
              {weeks.length === 0
                ? Array.from({ length: 53 }).map((_, wi) => (
                    <div key={wi} className="flex flex-col gap-[2px]">
                      {Array.from({ length: 7 }).map((_, di) => (
                        <div
                          key={di}
                          className="h-[12px] w-[12px] animate-pulse rounded-[2px]"
                          style={{ backgroundColor: LEVEL_BG[0] }}
                        />
                      ))}
                    </div>
                  ))
                : weeks.map((week, wi) => (
                    <div key={wi} className="flex flex-col gap-[2px]">
                      {week.map((cell, di) => (
                        <div
                          key={cell.date}
                          className="h-[12px] w-[12px] cursor-default rounded-[2px] transition-[outline] duration-100"
                          style={{
                            backgroundColor: LEVEL_BG[cell.level],
                            // outline instead of ring - doesn't affect layout and works
                            // without Tailwind color tokens
                            outline:
                              hovered?.date === cell.date
                                ? "1px solid hsl(var(--accent) / 0.80)"
                                : undefined,
                            outlineOffset: "1px",
                          }}
                          onMouseEnter={() => {
                            // Only update for days with actual closes so that the cursor
                            // can travel from an active cell through empty cells to the
                            // detail panel without the TX chips disappearing.
                            if (cell.count > 0) {
                              setHovered({
                                date: cell.date,
                                count: cell.count,
                                closes: closesByDate.get(cell.date) ?? [],
                                col: wi,
                                row: di,
                              });
                            }
                          }}
                        />
                      ))}
                    </div>
                  ))}
            </div>
          </div>
        </div>
      </div>

      {/* Detail panel at fixed height - never changes size so the component never jumps. */}
      <div className="h-[88px] overflow-hidden border-t border-white/5 px-4 py-3">
        {hovered ? (
          <div className="flex items-start gap-4">
            <div className="shrink-0">
              <span className="mkt-mono text-caption text-fg-subtle">
                {formatDate(SITE_LOCALE, `${hovered.date}T00:00:00Z`, {
                  month: "long",
                  day: "numeric",
                  year: "numeric",
                  timeZone: "UTC",
                })}
              </span>
              <p className="mt-0.5 mkt-mono text-caption text-white/75">
                {hovered.count === 0 ? T.noCloses : T.accountsClosed(hovered.count)}
              </p>
            </div>
            {hovered.closes.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {hovered.closes.slice(0, 5).map((r) => (
                  <a
                    key={r.txHash}
                    href={`https://stellar.expert/explorer/public/tx/${r.txHash}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mkt-mono rounded-md border border-white/10 bg-white/[0.03] px-2 py-0.5 text-caption text-fg-subtle transition-colors hover:border-accent/40 hover:text-accent"
                  >
                    {r.txHash.slice(0, 8)}… ↗
                  </a>
                ))}
                {hovered.closes.length > 5 && (
                  <span className="mkt-mono text-caption text-fg-subtle">
                    {T.moreCloses(hovered.closes.length - 5)}
                  </span>
                )}
              </div>
            )}
          </div>
        ) : (
          <p className="mkt-mono text-caption text-fg-subtle">{T.hint}</p>
        )}
      </div>
    </div>
  );
}
