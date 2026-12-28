import { isTerminalState, type ProcessDefinition } from '@civitai/moderation/process-definition';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Days are counted on the Pacific calendar, skipping weekends and US federal holidays. */
const PACIFIC = 'America/Los_Angeles';

const pacificDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: PACIFIC,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const pacificHour = new Intl.DateTimeFormat('en-GB', {
  timeZone: PACIFIC,
  hour: '2-digit',
  hourCycle: 'h23',
});

export const pacificDate = (at: Date) => pacificDay.format(at);
/** A calendar date, held as midnight UTC so date arithmetic can't cross a clock change. */
const calendarDate = (at: Date) => new Date(`${pacificDate(at)}T00:00:00Z`);
const plusDays = (d: Date, days: number) => new Date(d.getTime() + days * DAY_MS);

/** The `n`th given weekday (0 = Sunday) of a month (0-based), or its last with `n` = -1. */
function nthWeekday(year: number, month: number, weekday: number, n: number) {
  if (n < 0) {
    const last = new Date(Date.UTC(year, month + 1, 0));
    return plusDays(last, -((last.getUTCDay() - weekday + 7) % 7));
  }
  const first = new Date(Date.UTC(year, month, 1));
  return plusDays(first, ((weekday - first.getUTCDay() + 7) % 7) + (n - 1) * 7);
}

const observed = (year: number, month: number, day: number) => {
  const d = new Date(Date.UTC(year, month, day));
  const weekday = d.getUTCDay();
  return weekday === 6 ? plusDays(d, -1) : weekday === 0 ? plusDays(d, 1) : d;
};

const federalHolidays = (year: number) =>
  [
    observed(year, 0, 1),
    nthWeekday(year, 0, 1, 3),
    nthWeekday(year, 1, 1, 3),
    nthWeekday(year, 4, 1, -1),
    observed(year, 5, 19),
    observed(year, 6, 4),
    nthWeekday(year, 8, 1, 1),
    nthWeekday(year, 9, 1, 2),
    observed(year, 10, 11),
    nthWeekday(year, 10, 4, 4),
    observed(year, 11, 25),
  ].map((d) => d.getTime());

function isBusinessDay(d: Date) {
  const weekday = d.getUTCDay();
  if (weekday === 0 || weekday === 6) return false;
  // January 1st on a Saturday is observed on December 31st of the year before.
  const year = d.getUTCFullYear();
  return ![...federalHolidays(year), observed(year + 1, 0, 1).getTime()].includes(d.getTime());
}

/** The `days`th business day after the date `from` falls on; the next business day is day 1. */
function businessDate(from: Date, days: number) {
  let d = calendarDate(from);
  for (let left = days; left > 0; ) {
    d = plusDays(d, 1);
    if (isBusinessDay(d)) left--;
  }
  return d;
}

/** Midnight Pacific at the start of a calendar date. Clocks change at 2 AM, so midnight is never skipped. */
function pacificMidnight(date: Date) {
  const guess = new Date(date.getTime() + 8 * HOUR_MS);
  return pacificHour.format(guess) === '00' ? guess : new Date(guess.getTime() - HOUR_MS);
}

/** As long after Pacific midnight, `days` business days later; never past that day's end when the clocks change. */
export const addBusinessDays = (from: Date, days: number) =>
  new Date(
    pacificMidnight(businessDate(from, days)).getTime() +
      Math.min(from.getTime() - pacificMidnight(calendarDate(from)).getTime(), DAY_MS - 1)
  );

type Clock = ProcessDefinition['clocks'][number];

/**
 * When a window opens. Counted in business days, it is the start of the day after the `opensAfter`th,
 * because the other side has all of that last day to write.
 */
export function windowOpensAt(clock: Clock, receivedAt: Date) {
  if (clock.opensAfter === undefined) return null;
  return clock.businessDays !== undefined
    ? pacificMidnight(businessDate(receivedAt, clock.opensAfter + 1))
    : new Date(receivedAt.getTime() + clock.opensAfter * HOUR_MS);
}

function deadlineOf(clock: Clock, receivedAt: Date) {
  const due =
    clock.hours !== undefined
      ? new Date(receivedAt.getTime() + clock.hours * HOUR_MS)
      : addBusinessDays(receivedAt, clock.businessDays ?? 0);
  // A window warns one business day ahead, so the warning never falls on a weekend.
  const warn =
    clock.opensAfter !== undefined && clock.businessDays !== undefined
      ? addBusinessDays(receivedAt, clock.businessDays - 1)
      : clock.warnBeforeHours
      ? new Date(due.getTime() - clock.warnBeforeHours * HOUR_MS)
      : null;
  return { id: clock.id, due, warn };
}

/** The 48 hours an intimate-image request allows, for a case filed on another form. */
export const INTIMATE_CLOCK = 'intimate-image-48h';
const INTIMATE_HOURS = 48;
const INTIMATE_WARN_HOURS = 12;
export const intimateDeadline = (receivedAt: Date) =>
  new Date(receivedAt.getTime() + INTIMATE_HOURS * HOUR_MS);

/** The counter-notice state a reported lawsuit puts a case in, by the claimant or by staff. */
export const SUIT_FILED = 'suit-filed';

export type ClockFacts = {
  receivedAt: Date;
  state: string;
  decision: string | null;
  /** Definition transitions recorded on the case and not undone. */
  standingSteps: readonly string[];
  treatedAsIntimate: boolean;
};

/** Which clocks run, the earliest deadline among them, and whether the case is closed. */
export function caseClocks(def: ProcessDefinition, facts: ClockFacts) {
  const closed = facts.decision !== null || isTerminalState(def, facts.state);
  const stopped = new Set(
    def.transitions
      .filter((t) => facts.standingSteps.includes(t.id))
      .flatMap((t) => t.effects.flatMap((e) => (e.kind === 'stopClock' ? [e.clock] : [])))
  );
  const running = facts.treatedAsIntimate
    ? [
        {
          id: INTIMATE_CLOCK,
          due: intimateDeadline(facts.receivedAt),
          warn: new Date(
            facts.receivedAt.getTime() + (INTIMATE_HOURS - INTIMATE_WARN_HOURS) * HOUR_MS
          ),
        },
      ]
    : def.clocks
        .filter(
          (c) =>
            c.startsOn === 'receipt' &&
            !stopped.has(c.id) &&
            !(facts.state === SUIT_FILED && c.opensAfter !== undefined)
        )
        .map((c) => deadlineOf(c, facts.receivedAt));
  const first = running.reduce<(typeof running)[number] | null>(
    (a, b) => (!a || b.due < a.due ? b : a),
    null
  );
  return {
    closed,
    due: first?.due ?? null,
    warn: first?.warn ?? null,
    running: closed ? [] : running.map((c) => c.id),
  };
}
