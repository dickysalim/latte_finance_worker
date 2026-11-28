/** Today's date (YYYY-MM-DD) in the household's time zone, never UTC. */
export const todayIn = (timezone: string, nowSeconds: number): string => {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(nowSeconds * 1000);
  } catch {
    return todayIn("Asia/Jakarta", nowSeconds);
  }
};

/** A real calendar date written YYYY-MM-DD. */
export const isRealDate = (v: unknown): v is string => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
};

/** Day `day` of a month counted from year 0, or the last day of a shorter month. `month` may run past 11 or below 0. */
const dayOfMonth = (year: number, month: number, day: number): string => {
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(day, last))).toISOString().slice(0, 10);
};

const parts = (date: string) => date.split("-").map(Number) as [number, number, number];

/** `day` replaces the date's own day, which a short month may have cut. */
export const addMonths = (date: string, months: number, day?: number): string => {
  const [y, m, d] = parts(date);
  return dayOfMonth(y, m - 1 + months, day ?? d);
};

export type Cycle = { start: string; end: string };

/** The household's cycle that contains the date: from the start day of one month to the day before the next. */
export const cycleOf = (date: string, startDay: number): Cycle => {
  const [y, m] = parts(date);
  const month = date >= dayOfMonth(y, m - 1, startDay) ? m - 1 : m - 2;
  const next = new Date(`${dayOfMonth(y, month + 1, startDay)}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() - 1);
  return { start: dayOfMonth(y, month, startDay), end: next.toISOString().slice(0, 10) };
};

/** The date in the cycle on which day `day` of a month falls. */
export const dueIn = (cycle: Cycle, day: number): string => {
  const [y, m] = parts(cycle.start);
  const first = dayOfMonth(y, m - 1, day);
  return first >= cycle.start ? first : dayOfMonth(y, m, day);
};

/**
 * Where a loan stands against its schedule: term k (from 0) is due k months after `start`. `due_date` is the oldest
 * unpaid term's, and `terms_missed` counts the unpaid terms whose day has gone by.
 */
export const loanSchedule = ({ start, day, paid, total, today }: { start: string; day: number; paid: number; total: number; today: string }) => {
  let terms_missed = 0;
  while (paid + terms_missed < total && addMonths(start, paid + terms_missed, day) < today) terms_missed++;
  return { due_date: addMonths(start, Math.min(paid, total - 1), day), terms_missed };
};
