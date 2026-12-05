import { Hono, type Context } from "hono";
import type { AppEnv } from "../lib/http";
import { readBody } from "../lib/body";
import { conflict, mapDbError, notFound } from "../lib/errors";
import { requireAuth } from "../lib/auth";
import { newId } from "../lib/crypto";
import { runBatch } from "../lib/accounts";
import { amountError, entryNameError, failOnFields, flagError, isMoney } from "../lib/validate";
import { cycleOf, dueIn, isRealDate, type Cycle } from "../lib/dates";
import { askedCycle, calendarOf, categoryType, guardedTransactionStmt, insertStmt, nameUsed, requireAccount, requireRow, scope, sent, trimmed, updateStmt } from "../lib/ledger";

export const recurring = new Hono<AppEnv>();

const TABLE = "app_recurring_transaction";
const GONE = "Recurring bill not found";

type Row = {
  id: string;
  name: string;
  description: string;
  recurring_day: number;
  amount: number;
  category_id: string;
  account_id: string;
  auto_settle: number;
  start_date: string;
  end_date: string | null;
};

type Values = Record<"name" | "description" | "recurring_day" | "amount" | "auto_settle" | "start_date" | "end_date", unknown>;

function check(v: Values) {
  const name = v.name as string;
  const day = v.recurring_day as number;
  failOnFields({
    name: entryNameError(name),
    description: (v.description as string).length <= 500 ? null : "Description is at most 500 characters",
    recurring_day: Number.isInteger(day) && day >= 1 && day <= 31 ? null : "Day must be 1 to 31",
    amount: isMoney(v.amount, 0) ? null : "Amount must be 0 or more, with at most 2 decimals",
    auto_settle: flagError(v.auto_settle),
    start_date: isRealDate(v.start_date) ? null : "Date must be YYYY-MM-DD",
    end_date:
      v.end_date === null ? null : !isRealDate(v.end_date) ? "Date must be YYYY-MM-DD" : (v.end_date as string) < (v.start_date as string) ? "End date cannot be before the start date" : null,
  });
}

/** Its day in this cycle falls after the end date: nothing more is owed. */
const endedIn = (r: { end_date: string | null; recurring_day: number }, cycle: Cycle) => r.end_date !== null && dueIn(cycle, r.recurring_day) > r.end_date;

// ------------------------------------------------------------------ /recurring-create
recurring.post("/recurring-create", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const values = {
    name: trimmed(body.name),
    description: trimmed(body.description),
    recurring_day: body.recurring_day,
    amount: body.amount ?? 0,
    auto_settle: body.auto_settle ?? false,
    start_date: body.start_date ?? (await calendarOf(s)).today,
    end_date: body.end_date || null,
  };
  check(values);
  if (!(await categoryType(s, body.category_id))) throw notFound("Category not found");
  await requireAccount(s, body.account_id);
  if (await nameUsed(s, TABLE, values.name, "")) throw conflict("recurring_name_taken", "Recurring name already used");

  const id = newId();
  const row = { ...values, auto_settle: values.auto_settle ? 1 : 0, category_id: body.category_id, account_id: body.account_id };
  await runBatch(s.db, [insertStmt(s, TABLE, row, id)], mapDbError);
  return c.json({ id }, 201);
});

// ------------------------------------------------------------------ /recurring-update
recurring.post("/recurring-update", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const found = await requireRow<Row>(s, TABLE, body.id, GONE);
  const { today, startDay } = await calendarOf(s);
  if (endedIn(found, cycleOf(today, startDay))) throw conflict("recurring_ended", "This one has ended");
  const keep = <T>(v: unknown, old: T) => (sent(v) ? v : old);
  const values = {
    name: sent(body.name) ? trimmed(body.name) : found.name,
    description: sent(body.description) ? trimmed(body.description) : found.description,
    recurring_day: keep(body.recurring_day, found.recurring_day),
    amount: keep(body.amount, found.amount),
    auto_settle: keep(body.auto_settle, found.auto_settle === 1),
    start_date: keep(body.start_date, found.start_date),
    // Left out keeps it; null or empty takes it away.
    end_date: body.end_date === undefined ? found.end_date : body.end_date || null,
  };
  check(values);
  if (sent(body.account_id) && body.account_id !== found.account_id) await requireAccount(s, body.account_id);
  if (sent(body.category_id) && body.category_id !== found.category_id) {
    const next = await categoryType(s, body.category_id);
    if (!next) throw notFound("Category not found");
    if (next !== (await categoryType(s, found.category_id))) throw conflict("recurring_kind_fixed", "A bill cannot become an income, or the other way round");
  }
  if (await nameUsed(s, TABLE, values.name, found.id)) throw conflict("recurring_name_taken", "Recurring name already used");

  const row = {
    ...values,
    auto_settle: values.auto_settle ? 1 : 0,
    category_id: keep(body.category_id, found.category_id),
    account_id: keep(body.account_id, found.account_id),
  };
  await runBatch(s.db, [updateStmt(s, TABLE, found.id, row)], mapDbError);
  return c.json({});
});

// ------------------------------------------------------------------ /recurring-delete
recurring.post("/recurring-delete", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const found = await requireRow<Row>(s, TABLE, body.id, GONE);
  await runBatch(s.db, [updateStmt(s, TABLE, found.id, { is_active: 0 })], mapDbError);
  return c.json({});
});

// ------------------------------------------------------------------ /recurring-list
export async function listRecurring(c: Context<AppEnv>) {
  const body = await readBody(c, true);
  const s = scope(c);
  const { today, startDay } = await calendarOf(s);
  // `date` looks at the cycle holding it, as Home does for a past month. Today's cycle when left out.
  const { cycle, asOf } = askedCycle(body.date, today, startDay);
  const result = await s.db
    .prepare(
      `SELECT r.id, r.name, r.description, r.recurring_day, r.amount, r.category_id, r.account_id, r.auto_settle, r.start_date, r.end_date,
              g.type AS kind, k.name AS category_name, k.icon AS category_icon, g.color, a.name AS account_name,
              EXISTS (SELECT 1 FROM app_transaction t WHERE t.household_id = r.household_id AND t.ref_type = 'recurring' AND t.ref_id = r.id
                        AND t.is_active = 1 AND t."date" BETWEEN ?2 AND ?3) AS paid,
              h.payment_count, h.average_amount
       FROM ${TABLE} r
       LEFT JOIN (SELECT ref_id, COUNT(*) AS payment_count, CAST(AVG(amount) AS INTEGER) AS average_amount FROM app_transaction
                   WHERE household_id = ?1 AND ref_type = 'recurring' AND is_active = 1 GROUP BY ref_id) h ON h.ref_id = r.id
       JOIN app_transaction_category k ON k.household_id = r.household_id AND k.id = r.category_id
       JOIN app_transaction_group g ON g.household_id = k.household_id AND g.id = k.group_id
       JOIN app_financial_account a ON a.household_id = r.household_id AND a.id = r.account_id
       WHERE r.household_id = ?1 AND r.is_active = 1`,
    )
    .bind(s.hid, cycle.start, cycle.end)
    .all<Row & { paid: number; payment_count: number | null; average_amount: number | null }>();
  // Upcoming and ended ones are listed too, so they can still be changed or deleted.
  const order = { active: 0, upcoming: 1, ended: 2 };
  const items = result.results
    .map((r) => {
      const due_date = dueIn(cycle, r.recurring_day);
      const state: keyof typeof order = r.start_date > asOf ? "upcoming" : endedIn(r, cycle) ? "ended" : "active";
      const paid = r.paid === 1;
      // The due day has gone by unpaid. A day before the start date was never owed.
      const overdue = state === "active" && !paid && due_date < today && due_date >= r.start_date;
      // What was paid or received on it so far; the average (whole rupiah) is the guess for an amount that varies.
      return { ...r, auto_settle: r.auto_settle === 1, payment_count: r.payment_count ?? 0, paid, due_date, state, overdue };
    })
    .sort((a, b) => order[a.state] - order[b.state] || a.due_date.localeCompare(b.due_date) || a.name.localeCompare(b.name));
  return c.json({ recurring: items });
}
recurring.post("/recurring-list", requireAuth, listRecurring);

// ------------------------------------------------------------------ /recurring-pay
/** `also` is saved in the same batch. A refused payment saves nothing, so its statements must look at `changes()`. */
export async function payRecurring(c: Context<AppEnv>, body: Record<string, unknown>, also: D1PreparedStatement[] = []) {
  const s = scope(c);
  const found = await requireRow<Row>(s, TABLE, body.id, GONE);
  const { today, startDay } = await calendarOf(s);
  const date = body.date ?? today;
  const amount = body.amount ?? found.amount;
  // This payment only: the bill keeps its own account.
  const accountId = body.account_id ?? found.account_id;
  if (amount === 0) failOnFields({ amount: "Enter the amount" });
  failOnFields({
    amount: amountError(amount),
    date: isRealDate(date) ? null : "Date must be YYYY-MM-DD",
  });
  if ((date as string) < found.start_date) throw conflict("recurring_not_started", "This bill starts later");
  await requireAccount(s, accountId);

  const cycle = cycleOf(date as string, startDay);
  if (endedIn(found, cycle)) throw conflict("recurring_ended", "This one has ended");
  const id = newId();
  const [saved] = await runBatch(
    s.db,
    [
      guardedTransactionStmt(
        s,
        id,
        {
          date,
          name: found.name,
          description: found.description,
          amount,
          category_id: found.category_id,
          account_id: accountId,
          transaction_type: await categoryType(s, found.category_id),
          ref_type: "recurring",
          ref_id: found.id,
        },
        `NOT EXISTS (SELECT 1 FROM app_transaction WHERE household_id = ? AND ref_type = 'recurring' AND ref_id = ? AND is_active = 1 AND "date" BETWEEN ? AND ?)`,
        [s.hid, found.id, cycle.start, cycle.end],
      ),
      ...also,
    ],
    mapDbError,
  );
  if (!saved!.meta.changes) throw conflict("recurring_paid", "Already paid this cycle");
  return c.json({ id }, 201);
}
recurring.post("/recurring-pay", requireAuth, async (c) => payRecurring(c, await readBody(c)));
