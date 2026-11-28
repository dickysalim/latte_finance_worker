import { Hono } from "hono";
import type { AppEnv } from "../lib/http";
import { readBody } from "../lib/body";
import { conflict, mapDbError, notFound } from "../lib/errors";
import { requireAuth } from "../lib/auth";
import { newId } from "../lib/crypto";
import { runBatch } from "../lib/accounts";
import { failOnFields, isMoney } from "../lib/validate";
import { cycleOf, isRealDate } from "../lib/dates";
import { calendarOf, categoryType, insertStmt, requireRow, scope, sent, updateStmt, type Scope } from "../lib/ledger";

export const budget = new Hono<AppEnv>();

const TABLE = "app_budget";
const GONE = "Budget not found";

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
    amount: isMoney(v.amount, 0.01) ? null : "Amount must be more than 0, with at most 2 decimals",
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
  const values = {
    start_date: sent(body.start_date) ? body.start_date : found.start_date,
    // Left out keeps it; null or empty removes it.
    end_date: body.end_date === undefined ? found.end_date : body.end_date || null,
    amount: sent(body.amount) ? body.amount : found.amount,
    paid_offset: sent(body.paid_offset) ? body.paid_offset : found.paid_offset,
  };
  check(found.period_type, values);
  if (found.period_type === "monthly_cycle") {
    const column = found.category_id ? "category_id" : "group_id";
    await refuseShared(s, (await calendarOf(s)).startDay, column, found[column], values, found.id);
  }
  await runBatch(s.db, [updateStmt(s, TABLE, found.id, values)], mapDbError);
  return c.json({});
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
budget.post("/budget-list", requireAuth, async (c) => {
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
    if (b.period_type === "date_range") {
      const state = b.start_date > (date as string) ? "upcoming" : b.end_date! < (date as string) ? "ended" : "active";
      return { b, state, window: { start: b.start_date, end: b.end_date! } };
    }
    const first = cycleOf(b.start_date, startDay);
    const last = b.end_date ? cycleOf(b.end_date, startDay) : null;
    if (first.start > cycle.start) return { b, state: "upcoming", window: first };
    if (last && last.start < cycle.start) return { b, state: "ended", window: last };
    return { b, state: "active", window: cycle };
  });

  const spentIn = s.db.prepare(
    `SELECT COALESCE(SUM(t.amount), 0) AS total FROM app_transaction t
     JOIN app_transaction_category tk ON tk.household_id = t.household_id AND tk.id = t.category_id
     WHERE t.household_id = ?1 AND t.is_active = 1 AND t.transaction_type = 'expense' AND t.exclude_from_pnl = 0
       AND (tk.id = ?2 OR tk.group_id = ?3) AND t."date" BETWEEN ?4 AND ?5`,
  );
  const totals = rows.length
    ? await s.db.batch<{ total: number }>(rows.map(({ b, window }) => spentIn.bind(s.hid, b.category_id, b.group_id, window.start, window.end)))
    : [];
  const money = (n: number) => Math.round(n * 100) / 100;
  const budgets = rows.map(({ b, state }, i) => {
    const spent = money(b.paid_offset + totals[i]!.results[0]!.total);
    return { ...b, state, spent, remaining: money(b.amount - spent) };
  });
  return c.json({ budgets, cycle });
});
