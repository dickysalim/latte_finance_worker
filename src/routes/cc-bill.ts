import { Hono } from "hono";
import type { AppEnv } from "../lib/http";
import { readBody } from "../lib/body";
import { conflict, mapDbError } from "../lib/errors";
import { requireAuth } from "../lib/auth";
import { newId } from "../lib/crypto";
import { runBatch } from "../lib/accounts";
import { failOnFields, isMoney } from "../lib/validate";
import { isRealDate } from "../lib/dates";
import { calendarOf, guardedTransactionStmt, insertStmt, requireAccount, requireRow, scope, sent, updateStmt, type Scope } from "../lib/ledger";

export const ccBill = new Hono<AppEnv>();

const TABLE = "app_credit_card_bill";
const GONE = "Bill not found";

type Row = { id: string; account_id: string; date: string; amount: number; minimum_payment: number };

/** What was paid on a bill: the money that arrived on the card with this bill as its reference. */
const PAID_SQL =
  "SELECT ROUND(COALESCE(SUM(amount), 0), 2) FROM app_transaction WHERE household_id = ? AND ref_type = 'cc_bill' AND ref_id = ? AND is_active = 1 AND transaction_type = 'transfer_in'";

function check(date: unknown, amount: unknown, minimum: unknown) {
  failOnFields({
    date: isRealDate(date) ? null : "Date must be YYYY-MM-DD",
    amount: isMoney(amount, 0.01) ? null : "Amount must be more than 0, with at most 2 decimals",
    minimum_payment: isMoney(minimum, 0) && minimum <= (amount as number) ? null : "Minimum must be 0 up to the amount",
  });
}

const dateUsed = ({ db, hid }: Scope, account: string, date: unknown, except: string) =>
  db
    .prepare(`SELECT 1 FROM ${TABLE} WHERE household_id = ? AND account_id = ? AND "date" = ? AND is_active = 1 AND id <> ?`)
    .bind(hid, account, date, except)
    .first();

const taken = () => conflict("bill_date_taken", "A bill for this date already exists");

// ------------------------------------------------------------------ /cc-bill-create
ccBill.post("/cc-bill-create", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const minimum = body.minimum_payment ?? 0;
  check(body.date, body.amount, minimum);
  if ((await requireAccount(s, body.account_id)).type !== "credit_card") throw conflict("not_a_card", "Bills only exist for credit cards");
  if (await dateUsed(s, body.account_id as string, body.date, "")) throw taken();

  const id = newId();
  const row = { date: body.date, account_id: body.account_id, amount: body.amount, minimum_payment: minimum };
  await runBatch(s.db, [insertStmt(s, TABLE, row, id)], mapDbError);
  return c.json({ id }, 201);
});

// ------------------------------------------------------------------ /cc-bill-update
ccBill.post("/cc-bill-update", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const found = await requireRow<Row>(s, TABLE, body.id, GONE);
  if (sent(body.account_id) && body.account_id !== found.account_id) throw conflict("bill_card_fixed", "The card of a bill cannot change");
  const row = {
    date: sent(body.date) ? body.date : found.date,
    amount: sent(body.amount) ? body.amount : found.amount,
    minimum_payment: sent(body.minimum_payment) ? body.minimum_payment : found.minimum_payment,
  };
  check(row.date, row.amount, row.minimum_payment);
  if (await dateUsed(s, found.account_id, row.date, found.id)) throw taken();
  await runBatch(s.db, [updateStmt(s, TABLE, found.id, row)], mapDbError);
  return c.json({});
});

// ------------------------------------------------------------------ /cc-bill-delete
ccBill.post("/cc-bill-delete", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const found = await requireRow<Row>(s, TABLE, body.id, GONE);
  await runBatch(s.db, [updateStmt(s, TABLE, found.id, { is_active: 0 })], mapDbError);
  return c.json({});
});

// ------------------------------------------------------------------ /cc-bill-pay
// One transfer of two rows: out of the paying account, into the card.
ccBill.post("/cc-bill-pay", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const found = await requireRow<Row>(s, TABLE, body.bill_id, GONE);
  await requireAccount(s, body.from_account_id);
  if (body.from_account_id === found.account_id) throw conflict("same_account", "Choose two different accounts");
  await requireAccount(s, found.account_id);
  const date = body.date ?? (await calendarOf(s)).today;
  failOnFields({
    amount: isMoney(body.amount, 0.01) ? null : "Amount must be more than 0, with at most 2 decimals",
    date: isRealDate(date) ? null : "Date must be YYYY-MM-DD",
  });

  const id = newId();
  const row = (transaction_type: string, account_id: unknown) => ({
    date,
    name: "Credit card payment",
    amount: body.amount,
    account_id,
    transaction_type,
    transfer_id: id,
    ref_type: "cc_bill",
    ref_id: found.id,
  });
  // Both rows share the guard; the out row is not counted by it, so they pass or fail together.
  const guard = `ROUND(? - (${PAID_SQL}), 2) >= ?`;
  const binds = [found.amount, s.hid, found.id, body.amount];
  const [saved] = await runBatch(
    s.db,
    [
      guardedTransactionStmt(s, newId(), row("transfer_out", body.from_account_id), guard, binds),
      guardedTransactionStmt(s, newId(), row("transfer_in", found.account_id), guard, binds),
    ],
    mapDbError,
  );
  if (!saved!.meta.changes) throw conflict("over_remaining", "More than the remaining amount");
  return c.json({ transfer_id: id }, 201);
});

// ------------------------------------------------------------------ /cc-bill-list
ccBill.post("/cc-bill-list", requireAuth, async (c) => {
  const body = await readBody(c, true);
  const s = scope(c);
  const result = await s.db
    .prepare(
      `SELECT b.id, b.account_id, a.name AS account_name, b."date", b.amount, b.minimum_payment,
              ROUND(COALESCE((SELECT SUM(t.amount) FROM app_transaction t WHERE t.household_id = b.household_id AND t.ref_type = 'cc_bill' AND t.ref_id = b.id
                        AND t.is_active = 1 AND t.transaction_type = 'transfer_in'), 0), 2) AS paid
       FROM ${TABLE} b
       JOIN app_financial_account a ON a.household_id = b.household_id AND a.id = b.account_id
       WHERE b.household_id = ?1 AND b.is_active = 1 AND (?2 IS NULL OR b.account_id = ?2)
       ORDER BY b."date" DESC, a.name COLLATE NOCASE, b.id`,
    )
    .bind(s.hid, typeof body.account_id === "string" ? body.account_id : null)
    .all<Row & { paid: number }>();
  const bills = result.results.map((b) => {
    const remaining = Math.max(0, Math.round((b.amount - b.paid) * 100) / 100);
    return { ...b, remaining, settled: remaining === 0 };
  });
  return c.json({ bills });
});
