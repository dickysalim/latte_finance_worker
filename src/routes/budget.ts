import { Hono, type Context } from "hono";
import type { AppEnv } from "../lib/http";
import { readBody } from "../lib/body";
import { conflict, mapDbError, notFound } from "../lib/errors";
import { requireAuth } from "../lib/auth";
import { newId } from "../lib/crypto";
import { runBatch } from "../lib/accounts";
import { amountError, failOnFields, isMoney, roundMoney } from "../lib/validate";
import { addMonths, cycleOf, isRealDate, type Cycle } from "../lib/dates";
import { calendarOf, categoryType, insertStmt, requireRow, scope, sent, updateStmt, type Scope } from "../lib/ledger";

export const budget = new Hono<AppEnv>();

const TABLE = "app_budget";
const GONE = "Budget not found";
const CYCLES = "app_budget_adjustment_cycle";
/** The most cycles of one budget that are listed or kept. */
const MAX_CYCLES = 120;

type Row = {
  id: string;
  category_id: string | null;
  group_id: string | null;
  period_type: "monthly_cycle" | "date_range";
  start_date: string;
  end_date: string | null;
  amount: number;
  paid_offset: number;
};

function check(period: unknown, v: { start_date: unknown; end_date: unknown; amount: unknown; paid_offset: unknown }, extra: Record<string, string | null> = {}) {
  const range = period === "date_range";
  failOnFields({
    ...extra,
    period_type: range || period === "monthly_cycle" ? null : "Choose monthly_cycle or date_range",
    amount: amountError(v.amount),
    start_date: isRealDate(v.start_date) ? null : "Date must be YYYY-MM-DD",
    // A monthly budget may leave it out: it then repeats until it is given one.
    end_date:
      (!range && !sent(v.end_date)) || (isRealDate(v.end_date) && v.end_date >= (v.start_date as string))
        ? null
        : "End date must be on or after the start date",
    paid_offset: range
      ? isMoney(v.paid_offset, 0)
        ? null
        : "Must be 0 or more, with at most 2 decimals"
      : v.paid_offset
        ? "Only a date range budget has this"
        : null,
  });
}

const groupType = async ({ db, hid }: Scope, id: unknown) =>
  (await db
    .prepare("SELECT type FROM app_transaction_group WHERE household_id = ? AND id = ? AND is_active = 1")
    .bind(hid, typeof id === "string" ? id : "")
    .first<{ type: string }>())?.type ?? null;

/** Two monthly budgets on one target may not share a cycle. */
async function refuseShared({ db, hid }: Scope, startDay: number, column: string, target: unknown, v: { start_date: unknown; end_date: unknown }, except = "") {
  const cycles = (start: unknown, end: unknown) => ({
    first: cycleOf(start as string, startDay).start,
    last: end ? cycleOf(end as string, startDay).start : "9999-12-31",
  });
  const mine = cycles(v.start_date, v.end_date);
  const others = await db
    .prepare(`SELECT start_date, end_date FROM ${TABLE} WHERE household_id = ? AND ${column} = ? AND period_type = 'monthly_cycle' AND is_active = 1 AND id <> ?`)
    .bind(hid, target, except)
    .all<{ start_date: string; end_date: string | null }>();
  const shared = others.results.some((o) => {
    const theirs = cycles(o.start_date, o.end_date);
    return mine.first <= theirs.last && theirs.first <= mine.last;
  });
  if (shared) throw conflict("budget_exists", "A monthly budget already exists for these months, edit it");
}

/** The name a cycle is stored under: the first day of the month it starts in. */
const monthOf = (cycle: Cycle) => `${cycle.start.slice(0, 7)}-01`;
const previous = (cycle: Cycle, startDay: number) => cycleOf(addMonths(cycle.start, -1, startDay), startDay);

/** The cycles from `last` back to `first`, newest first. */
function cyclesBack(first: Cycle, last: Cycle, startDay: number) {
  const found: Cycle[] = [];
  for (let c = last; c.start >= first.start && found.length < MAX_CYCLES; c = previous(c, startDay)) found.push(c);
  return found;
}

/** A budget's cycles up to `until`, newest first, none past its end. */
function cyclesOf(b: Row, until: Cycle, startDay: number) {
  const end = b.end_date ? cycleOf(b.end_date, startDay) : null;
  return cyclesBack(cycleOf(b.start_date, startDay), end && end.start < until.start ? end : until, startDay);
}

type Own = { id: string; budget_id: string; cycle_month: string; amount: number; adjusted: number };

/** The cycles that have an amount of their own, found by budget and month. */
async function ownAmounts({ db, hid }: Scope) {
  const found = await db
    .prepare(`SELECT id, budget_id, cycle_month, amount, adjusted FROM ${CYCLES} WHERE household_id = ? AND is_active = 1`)
    .bind(hid)
    .all<Own>();
  return new Map(found.results.map((o) => [`${o.budget_id} ${o.cycle_month}`, o]));
}

/** Where a budget stands in the cycle holding `date`: a monthly one goes by whole cycles, a date range by its days. */
function stateOn(b: { period_type: string; start_date: string; end_date: string | null }, cycle: Cycle, date: string, startDay: number): "upcoming" | "active" | "ended" {
  if (b.period_type === "date_range") return b.start_date > date ? "upcoming" : b.end_date! < date ? "ended" : "active";
  if (cycleOf(b.start_date, startDay).start > cycle.start) return "upcoming";
  return b.end_date && cycleOf(b.end_date, startDay).start < cycle.start ? "ended" : "active";
}

/** A kept amount only counts for a past cycle; a member's adjustment always counts. */
function amountIn(b: Row, own: Map<string, Own>, cycle: Cycle, current: Cycle) {
  const o = b.period_type === "monthly_cycle" ? own.get(`${b.id} ${monthOf(cycle)}`) : undefined;
  const counts = o && (o.adjusted || monthOf(cycle) < monthOf(current));
  return { amount: counts ? o.amount : b.amount, adjusted: !!(counts && o.adjusted) };
}

/** What was spent on a budget's target in each of the date windows. */
async function spentIn({ db, hid }: Scope, wanted: { b: Row; window: Cycle }[]) {
  if (!wanted.length) return [];
  const stmt = db.prepare(
    `SELECT COALESCE(SUM(t.amount), 0) AS total FROM app_transaction t
     JOIN app_transaction_category tk ON tk.household_id = t.household_id AND tk.id = t.category_id
     WHERE t.household_id = ?1 AND t.is_active = 1 AND t.transaction_type = 'expense' AND t.exclude_from_pnl = 0
       AND (tk.id = ?2 OR tk.group_id = ?3) AND t."date" BETWEEN ?4 AND ?5`,
  );
  const totals = await db.batch<{ total: number }>(wanted.map(({ b, window }) => stmt.bind(hid, b.category_id, b.group_id, window.start, window.end)));
  return totals.map((t) => t.results[0]!.total);
}

// ------------------------------------------------------------------ /budget-create
budget.post("/budget-create", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const values = {
    start_date: body.start_date,
    end_date: body.end_date || null,
    amount: body.amount,
    paid_offset: body.paid_offset ?? 0,
  };
  check(body.period_type, values, { category_id: sent(body.category_id) !== sent(body.group_id) ? null : "Pick a category or a group" });

  const byCategory = sent(body.category_id);
  const column = byCategory ? "category_id" : "group_id";
  const target = body[column];
  const type = byCategory ? await categoryType(s, target) : await groupType(s, target);
  if (!type) throw notFound("Target not found");
  if (type !== "expense") throw conflict("category_type", "Budgets are for expenses only");
  if (body.period_type === "monthly_cycle") await refuseShared(s, (await calendarOf(s)).startDay, column, target, values);

  const id = newId();
  await runBatch(s.db, [insertStmt(s, TABLE, { ...values, period_type: body.period_type, [column]: target }, id)], mapDbError);
  return c.json({ id }, 201);
});

// ------------------------------------------------------------------ /budget-update
budget.post("/budget-update", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const found = await requireRow<Row>(s, TABLE, body.id, GONE);
  if ((["category_id", "group_id", "period_type"] as const).some((k) => sent(body[k]) && body[k] !== found[k])) {
    throw conflict("budget_target_fixed", "The target of a budget cannot change");
  }
  const { today, startDay } = await calendarOf(s);
  if (stateOn(found, cycleOf(today, startDay), today, startDay) === "ended") throw conflict("budget_ended", "This budget has ended, it cannot be changed");
  const values = {
    start_date: sent(body.start_date) ? body.start_date : found.start_date,
    // Left out keeps it; null or empty removes it.
    end_date: body.end_date === undefined ? found.end_date : body.end_date || null,
    amount: sent(body.amount) ? body.amount : found.amount,
    paid_offset: sent(body.paid_offset) ? body.paid_offset : found.paid_offset,
  };
  check(found.period_type, values);
  const keep = [];
  if (found.period_type === "monthly_cycle") {
    const column = found.category_id ? "category_id" : "group_id";
    await refuseShared(s, startDay, column, found[column], values, found.id);
    // A new amount counts from this cycle on: past cycles keep the old one.
    if (values.amount !== found.amount) {
      const own = await ownAmounts(s);
      for (const cycle of cyclesOf(found, previous(cycleOf(today, startDay), startDay), startDay)) {
        if (own.has(`${found.id} ${monthOf(cycle)}`)) continue;
        keep.push(insertStmt(s, CYCLES, { budget_id: found.id, cycle_month: monthOf(cycle), amount: found.amount, adjusted: 0 }));
      }
    }
  }
  await runBatch(s.db, [...keep, updateStmt(s, TABLE, found.id, values)], mapDbError);
  return c.json({});
});

// ------------------------------------------------------------------ /budget-adjust
// Sets the amount of the current cycle only. A null amount goes back to the budget's own.
budget.post("/budget-adjust", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const found = await requireRow<Row>(s, TABLE, body.id, GONE);
  const amount = body.amount;
  failOnFields({ amount: amount === null ? null : amountError(amount) });
  if (found.period_type !== "monthly_cycle") throw conflict("budget_range", "Only a monthly budget can be adjusted");
  const { today, startDay } = await calendarOf(s);
  const current = cycleOf(today, startDay);
  if (cyclesOf(found, current, startDay)[0]?.start !== current.start) throw conflict("budget_not_running", "This budget does not cover the current cycle");

  const old = (await ownAmounts(s)).get(`${found.id} ${monthOf(current)}`);
  const writes = old ? [updateStmt(s, CYCLES, old.id, { is_active: 0 })] : [];
  if (amount !== null && amount !== found.amount) {
    writes.push(insertStmt(s, CYCLES, { budget_id: found.id, cycle_month: monthOf(current), amount, adjusted: 1 }));
  }
  if (writes.length) await runBatch(s.db, writes, mapDbError);
  return c.json({});
});

// ------------------------------------------------------------------ /budget-history
// Each cycle of a budget up to the current one, newest first.
budget.post("/budget-history", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const found = await requireRow<Row>(s, TABLE, body.id, GONE);
  const { today, startDay } = await calendarOf(s);
  const current = cycleOf(today, startDay);
  const range = found.period_type === "date_range";
  const own = await ownAmounts(s);
  // A date range only counts the days inside it.
  const wanted = cyclesOf(found, current, startDay).map((cycle) => ({
    b: found,
    cycle,
    window: range
      ? { start: cycle.start > found.start_date ? cycle.start : found.start_date, end: cycle.end < found.end_date! ? cycle.end : found.end_date! }
      : cycle,
  }));
  const spent = await spentIn(s, wanted);
  const months = wanted.map(({ cycle, window }, i) => ({
    cycle_month: monthOf(cycle),
    start: window.start,
    end: window.end,
    current: cycle.start === current.start,
    ...amountIn(found, own, cycle, current),
    spent: roundMoney(spent[i]!),
  }));
  return c.json({ months });
});

// ------------------------------------------------------------------ /budget-delete
budget.post("/budget-delete", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const found = await requireRow<Row>(s, TABLE, body.id, GONE);
  await runBatch(s.db, [updateStmt(s, TABLE, found.id, { is_active: 0 })], mapDbError);
  return c.json({});
});

// ------------------------------------------------------------------ /budget-list
export async function listBudgets(c: Context<AppEnv>) {
  const body = await readBody(c, true);
  const s = scope(c);
  const { today, startDay } = await calendarOf(s);
  const date = body.date ?? today;
  failOnFields({ date: isRealDate(date) ? null : "Date must be YYYY-MM-DD" });
  const cycle = cycleOf(date as string, startDay);
  const found = await s.db
    .prepare(
      `SELECT b.id, b.category_id, b.group_id, b.period_type, b.start_date, b.end_date, b.amount, b.paid_offset,
              COALESCE(k.name, g.name) AS target_name, COALESCE(k.icon, g.icon) AS target_icon, g.color
       FROM ${TABLE} b
       LEFT JOIN app_transaction_category k ON k.household_id = b.household_id AND k.id = b.category_id
       JOIN app_transaction_group g ON g.household_id = b.household_id AND g.id = COALESCE(b.group_id, k.group_id)
       WHERE b.household_id = ?1 AND b.is_active = 1
       ORDER BY b.period_type DESC, target_name COLLATE NOCASE, b.start_date, b.id`,
    )
    .bind(s.hid)
    .all<Row>();

  // A monthly budget counts one cycle: this one, or its first when it has not started, or its last when it has ended.
  const rows = found.results.map((b) => {
    const state = stateOn(b, cycle, date as string, startDay);
    if (b.period_type === "date_range") return { b, state, window: { start: b.start_date, end: b.end_date! } };
    return { b, state, window: state === "upcoming" ? cycleOf(b.start_date, startDay) : state === "ended" ? cycleOf(b.end_date!, startDay) : cycle };
  });

  const own = await ownAmounts(s);
  const totals = await spentIn(s, rows);
  const budgets = rows.map(({ b, state, window }, i) => {
    const spent = roundMoney(b.paid_offset + totals[i]!);
    const { amount: cycle_amount, adjusted } = amountIn(b, own, window, cycle);
    return { ...b, state, cycle_amount, adjusted, spent, remaining: roundMoney(cycle_amount - spent) };
  });
  return c.json({ budgets, cycle });
}
budget.post("/budget-list", requireAuth, listBudgets);
