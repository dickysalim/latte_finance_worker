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
    end_date: range
      ? isRealDate(v.end_date) && v.end_date >= (v.start_date as string)
        ? null
        : "End date must be on or after the start date"
      : sent(v.end_date)
        ? "A monthly budget has no end date"
        : null,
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

// ------------------------------------------------------------------ /budget-create
budget.post("/budget-create", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const values = {
    start_date: body.start_date,
    end_date: body.end_date ?? null,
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
  if (body.period_type === "monthly_cycle") {
    const used = await s.db
      .prepare(`SELECT 1 FROM ${TABLE} WHERE household_id = ? AND ${column} = ? AND period_type = 'monthly_cycle' AND is_active = 1`)
      .bind(s.hid, target)
      .first();
    if (used) throw conflict("budget_exists", "A monthly budget already exists, edit it");
  }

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
    end_date: sent(body.end_date) ? body.end_date : found.end_date,
    amount: sent(body.amount) ? body.amount : found.amount,
    paid_offset: sent(body.paid_offset) ? body.paid_offset : found.paid_offset,
  };
  check(found.period_type, values);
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
  const result = await s.db
    .prepare(
      `SELECT b.id, b.category_id, b.group_id, b.period_type, b.start_date, b.end_date, b.amount, b.paid_offset,
              COALESCE(k.name, g.name) AS target_name, COALESCE(k.icon, g.icon) AS target_icon, g.color,
              ROUND(b.paid_offset + COALESCE((
                SELECT SUM(t.amount) FROM app_transaction t
                JOIN app_transaction_category tk ON tk.household_id = t.household_id AND tk.id = t.category_id
                WHERE t.household_id = b.household_id AND t.is_active = 1 AND t.transaction_type = 'expense' AND t.exclude_from_pnl = 0
                  AND (tk.id = b.category_id OR tk.group_id = b.group_id)
                  AND t."date" BETWEEN CASE b.period_type WHEN 'date_range' THEN b.start_date ELSE ?2 END
                                   AND CASE b.period_type WHEN 'date_range' THEN b.end_date ELSE ?3 END), 0), 2) AS spent
       FROM ${TABLE} b
       LEFT JOIN app_transaction_category k ON k.household_id = b.household_id AND k.id = b.category_id
       JOIN app_transaction_group g ON g.household_id = b.household_id AND g.id = COALESCE(b.group_id, k.group_id)
       WHERE b.household_id = ?1 AND b.is_active = 1 AND (b.period_type = 'date_range' OR b.start_date <= ?3)
       ORDER BY b.period_type DESC, target_name COLLATE NOCASE, b.id`,
    )
    .bind(s.hid, cycle.start, cycle.end)
    .all<Row & { spent: number }>();
  const budgets = result.results.map((b) => ({ ...b, remaining: Math.round((b.amount - b.spent) * 100) / 100 }));
  return c.json({ budgets, cycle });
});
