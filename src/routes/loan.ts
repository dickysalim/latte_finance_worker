import { Hono, type Context } from "hono";
import type { AppEnv } from "../lib/http";
import { readBody } from "../lib/body";
import { conflict, mapDbError } from "../lib/errors";
import { requireAuth } from "../lib/auth";
import { newId } from "../lib/crypto";
import { runBatch } from "../lib/accounts";
import { amountError, entryNameError, failOnFields, isMoney } from "../lib/validate";
import { addMonths, dueIn, isRealDate, loanSchedule } from "../lib/dates";
import { askedCycle, calendarOf, categoryType, guardedTransactionStmt, insertStmt, nameUsed, requireAccount, requireRow, scope, sent, trimmed, updateStmt, type Scope } from "../lib/ledger";

export const loan = new Hono<AppEnv>();

const TABLE = "app_loan";
const GONE = "Loan not found";

type Row = {
  id: string;
  name: string;
  account_id: string;
  category_id: string;
  interest_rate: number;
  monthly_payment_amount: number;
  total_terms: number;
  terms_paid_offset: number;
  start_date: string;
  payment_day: number | null;
};

type Values = Record<"name" | "interest_rate" | "monthly_payment_amount" | "total_terms" | "terms_paid_offset" | "payment_day", unknown>;

function check(v: Values) {
  const name = v.name as string;
  const total = v.total_terms as number;
  const offset = v.terms_paid_offset as number;
  failOnFields({
    name: entryNameError(name),
    interest_rate: typeof v.interest_rate === "number" && v.interest_rate >= 0 ? null : "Interest must be 0 or more",
    monthly_payment_amount: isMoney(v.monthly_payment_amount, 0.01) ? null : "Payment must be more than 0, with at most 2 decimals",
    total_terms: Number.isInteger(total) && total > 0 && total <= 1200 ? null : "Terms must be 1 to 1200",
    terms_paid_offset: Number.isInteger(offset) && offset >= 0 && offset <= total ? null : "Cannot be more than the total terms",
    payment_day: Number.isInteger(v.payment_day) && (v.payment_day as number) >= 1 && (v.payment_day as number) <= 31 ? null : "Day must be 1 to 31",
  });
}

const dayOf = (l: Row) => l.payment_day ?? Number(l.start_date.slice(8));

/**
 * The first payment date: the next unpaid payment date, less one month for each term already paid.
 * The user names that date, so the result does not depend on the day it is entered. Left out, it is the next one from today.
 */
const firstPayment = (today: string, day: number, paid: number, chosen: unknown) => {
  const thisMonth = addMonths(today, 0, day);
  const assumed = thisMonth >= today ? thisMonth : addMonths(today, 1, day);
  const next = sent(chosen) ? chosen : assumed;
  failOnFields({ next_due: isRealDate(next) && addMonths(next, 0, day) === next ? null : "Must be a payment date on the monthly due day" });
  return addMonths(next as string, -paid, day);
};

const requireExpense = async (s: Scope, id: unknown) => {
  if ((await categoryType(s, id)) !== "expense") throw conflict("category_type", "Choose an expense category");
};

const payments = async ({ db, hid }: Scope, id: string) =>
  (await db
    .prepare("SELECT COUNT(*) AS n FROM app_transaction WHERE household_id = ? AND ref_type = 'loan' AND ref_id = ? AND is_active = 1")
    .bind(hid, id)
    .first<{ n: number }>())!.n;

// ------------------------------------------------------------------ /loan-create
loan.post("/loan-create", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const values = {
    name: trimmed(body.name),
    interest_rate: body.interest_rate ?? 0,
    monthly_payment_amount: body.monthly_payment_amount,
    total_terms: body.total_terms,
    terms_paid_offset: body.terms_paid_offset ?? 0,
    payment_day: body.payment_day,
  };
  check(values);
  await requireExpense(s, body.category_id);
  await requireAccount(s, body.account_id);
  if (await nameUsed(s, TABLE, values.name, "")) throw conflict("loan_name_taken", "Loan name already used");

  const id = newId();
  const start_date = firstPayment((await calendarOf(s)).today, values.payment_day as number, values.terms_paid_offset as number, body.next_due);
  await runBatch(s.db, [insertStmt(s, TABLE, { ...values, start_date, category_id: body.category_id, account_id: body.account_id }, id)], mapDbError);
  return c.json({ id }, 201);
});

// ------------------------------------------------------------------ /loan-update
loan.post("/loan-update", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const found = await requireRow<Row>(s, TABLE, body.id, GONE);
  const paidHere = await payments(s, found.id);
  const keep = <T>(v: unknown, old: T) => (sent(v) ? v : old);
  const values = {
    name: sent(body.name) ? trimmed(body.name) : found.name,
    interest_rate: keep(body.interest_rate, found.interest_rate),
    monthly_payment_amount: keep(body.monthly_payment_amount, found.monthly_payment_amount),
    total_terms: keep(body.total_terms, found.total_terms),
    terms_paid_offset: keep(body.terms_paid_offset, found.terms_paid_offset),
    payment_day: keep(body.payment_day, dayOf(found)),
  };
  check(values);
  if ((values.total_terms as number) < (values.terms_paid_offset as number) + paidHere) {
    throw conflict("loan_terms", "Fewer terms than already paid");
  }
  if (found.terms_paid_offset + paidHere >= found.total_terms) throw conflict("loan_paid", "Fully paid, it cannot be changed");
  if (sent(body.category_id) && body.category_id !== found.category_id) await requireExpense(s, body.category_id);
  if (sent(body.account_id) && body.account_id !== found.account_id) await requireAccount(s, body.account_id);
  if (await nameUsed(s, TABLE, values.name, found.id)) throw conflict("loan_name_taken", "Loan name already used");

  // The schedule moves only by what was changed, not by when the edit happens, unless the user names the next unpaid date.
  const start_date = sent(body.next_due)
    ? firstPayment((await calendarOf(s)).today, values.payment_day as number, (values.terms_paid_offset as number) + paidHere, body.next_due)
    : addMonths(found.start_date, found.terms_paid_offset - (values.terms_paid_offset as number), values.payment_day as number);
  const row = { ...values, start_date, category_id: keep(body.category_id, found.category_id), account_id: keep(body.account_id, found.account_id) };
  await runBatch(s.db, [updateStmt(s, TABLE, found.id, row)], mapDbError);
  return c.json({});
});

// ------------------------------------------------------------------ /loan-delete
loan.post("/loan-delete", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const found = await requireRow<Row>(s, TABLE, body.id, GONE);
  await runBatch(s.db, [updateStmt(s, TABLE, found.id, { is_active: 0 })], mapDbError);
  return c.json({});
});

// ------------------------------------------------------------------ /loan-list
export async function listLoans(c: Context<AppEnv>) {
  const body = await readBody(c, true);
  const s = scope(c);
  const { today, startDay } = await calendarOf(s);
  // `date` looks at the cycle holding it: `paid` and `cycle_due` are that cycle's.
  const { cycle } = askedCycle(body.date, today, startDay);
  const result = await s.db
    .prepare(
      `SELECT l.id, l.name, l.account_id, l.category_id, l.interest_rate, l.monthly_payment_amount, l.total_terms, l.terms_paid_offset, l.start_date, l.payment_day,
              k.name AS category_name, k.icon AS category_icon, g.color, a.name AS account_name,
              l.terms_paid_offset + (SELECT COUNT(*) FROM app_transaction t WHERE t.household_id = l.household_id AND t.ref_type = 'loan' AND t.ref_id = l.id AND t.is_active = 1) AS terms_paid,
              EXISTS (SELECT 1 FROM app_transaction t WHERE t.household_id = l.household_id AND t.ref_type = 'loan' AND t.ref_id = l.id AND t.is_active = 1
                        AND t."date" BETWEEN ?2 AND ?3) AS paid,
              (SELECT COALESCE(SUM(t.amount), 0) FROM app_transaction t WHERE t.household_id = l.household_id AND t.ref_type = 'loan' AND t.ref_id = l.id AND t.is_active = 1) AS paid_here
       FROM app_loan l
       JOIN app_transaction_category k ON k.household_id = l.household_id AND k.id = l.category_id
       JOIN app_transaction_group g ON g.household_id = k.household_id AND g.id = k.group_id
       JOIN app_financial_account a ON a.household_id = l.household_id AND a.id = l.account_id
       WHERE l.household_id = ?1 AND l.is_active = 1
       ORDER BY l.name COLLATE NOCASE, l.id`,
    )
    .bind(s.hid, cycle.start, cycle.end)
    .all<Row & { terms_paid: number; paid: number; paid_here: number }>();
  const loans = result.results.map(({ paid_here, ...l }) => {
    const day = dayOf(l);
    const { due_date, terms_missed } = loanSchedule({ start: l.start_date, day, paid: l.terms_paid, total: l.total_terms, today });
    return {
      ...l,
      terms_left: l.total_terms - l.terms_paid,
      payment_day: day,
      finish_date: addMonths(l.start_date, l.total_terms, day),
      // Terms paid before the loan was added are taken at the monthly payment.
      paid_amount: Math.round((l.terms_paid_offset * l.monthly_payment_amount + paid_here) * 100) / 100,
      paid: l.paid === 1,
      due_date,
      cycle_due: dueIn(cycle, day),
      terms_missed,
    };
  });
  return c.json({ loans });
}
loan.post("/loan-list", requireAuth, listLoans);

// ------------------------------------------------------------------ /loan-pay
/** `also` is saved in the same batch. A refused payment saves nothing, so its statements must look at `changes()`. */
export async function payLoan(c: Context<AppEnv>, body: Record<string, unknown>, also: D1PreparedStatement[] = []) {
  const s = scope(c);
  const found = await requireRow<Row>(s, TABLE, body.loan_id, GONE);
  const date = body.date ?? (await calendarOf(s)).today;
  const amount = body.amount ?? found.monthly_payment_amount;
  // This payment only: the loan keeps its own account.
  const accountId = body.account_id ?? found.account_id;
  failOnFields({
    amount: amountError(amount),
    date: isRealDate(date) ? null : "Date must be YYYY-MM-DD",
  });
  await requireAccount(s, accountId);

  const id = newId();
  const [saved] = await runBatch(
    s.db,
    [
      guardedTransactionStmt(
        s,
        id,
        { date, name: found.name, amount, category_id: found.category_id, account_id: accountId, transaction_type: "expense", ref_type: "loan", ref_id: found.id },
        "(SELECT COUNT(*) FROM app_transaction WHERE household_id = ? AND ref_type = 'loan' AND ref_id = ? AND is_active = 1) < ?",
        [s.hid, found.id, found.total_terms - found.terms_paid_offset],
      ),
      ...also,
    ],
    mapDbError,
  );
  if (!saved!.meta.changes) throw conflict("loan_paid_off", "Loan is already fully paid");
  return c.json({ id }, 201);
}
loan.post("/loan-pay", requireAuth, async (c) => payLoan(c, await readBody(c)));
