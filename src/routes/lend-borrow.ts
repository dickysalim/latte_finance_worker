import { Hono } from "hono";
import type { AppEnv } from "../lib/http";
import { readBody } from "../lib/body";
import { conflict, mapDbError } from "../lib/errors";
import { requireAuth } from "../lib/auth";
import { newId } from "../lib/crypto";
import { runBatch } from "../lib/accounts";
import { failOnFields, isMoney } from "../lib/validate";
import { isRealDate } from "../lib/dates";
import { calendarOf, guardedTransactionStmt, insertStmt, requireAccount, requireRow, scope, sent, trimmed, updateStmt, type Scope } from "../lib/ledger";

export const lendBorrow = new Hono<AppEnv>();

const TABLE = "app_lend_borrow";
const GONE = "Record not found";

type Direction = "lend" | "borrow";
type Row = {
  id: string;
  direction: Direction;
  name: string;
  person_name: string;
  description: string;
  amount: number;
  date: string;
  due_date: string | null;
  paid_offset: number;
  account_id: string;
  closed_date: string | null;
};

// The first transaction moves the money one way, every repayment moves it back.
export const FIRST = { lend: "debt_out", borrow: "debt_in" } as const;
const BACK = { lend: "debt_in", borrow: "debt_out" } as const;
const TEXT = {
  lend: { first: "Lent to", back: "Repayment from" },
  borrow: { first: "Borrowed from", back: "Repayment to" },
} as const;

/** What was paid back through the app, for the row aliased `l`. */
const REPAID = `(SELECT COALESCE(SUM(t.amount), 0) FROM app_transaction t WHERE t.household_id = l.household_id AND t.ref_type = 'lend_borrow' AND t.ref_id = l.id
   AND t.is_active = 1 AND t.transaction_type = CASE l.direction WHEN 'lend' THEN 'debt_in' ELSE 'debt_out' END)`;
export const LEND_BORROW_REMAINING = `ROUND(l.amount - l.paid_offset - ${REPAID}, 2)`;

/** Whether a transaction is left out of profit and loss. Lend and borrow money is, unless it is said to count. */
const excludedOr = (value: unknown, otherwise: boolean) => {
  const excluded = value ?? otherwise;
  failOnFields({ exclude_from_pnl: typeof excluded === "boolean" ? null : "Must be true or false" });
  return excluded ? 1 : 0;
};

const money = (n: number) => Math.round(n * 100) / 100;

const repaidOf = async ({ db, hid }: Scope, id: string) =>
  (await db
    .prepare(`SELECT ${REPAID} AS repaid, ${LEND_BORROW_REMAINING} AS remaining FROM ${TABLE} l WHERE l.household_id = ? AND l.id = ?`)
    .bind(hid, id)
    .first<{ repaid: number; remaining: number }>())!;

type Values = Pick<Row, "name" | "person_name" | "description" | "amount" | "date" | "due_date" | "paid_offset">;

function check(v: Record<keyof Values, unknown>) {
  const within = (value: unknown, max: number) => typeof value === "string" && value.length >= 1 && value.length <= max;
  failOnFields({
    name: within(v.name, 100) ? null : "Name must be 1 to 100 characters",
    person_name: within(v.person_name, 100) ? null : "Person must be 1 to 100 characters",
    description: typeof v.description === "string" && v.description.length <= 500 ? null : "Description is at most 500 characters",
    amount: isMoney(v.amount, 0.01) ? null : "Amount must be more than 0, with at most 2 decimals",
    date: isRealDate(v.date) ? null : "Date must be YYYY-MM-DD",
    due_date: v.due_date === null ? null : !isRealDate(v.due_date) ? "Date must be YYYY-MM-DD" : (v.due_date as string) >= (v.date as string) ? null : "Due date cannot be before the date",
    paid_offset: !isMoney(v.paid_offset, 0) ? "Must be 0 or more, with at most 2 decimals" : (v.paid_offset as number) <= (v.amount as number) ? null : "Cannot be more than the amount",
  });
}

/** Money that moved the balance moved in full, so nothing was paid back before the app. */
const noOffset = (offset: unknown) =>
  failOnFields({ paid_offset: offset === 0 ? null : "Only when the amount is not counted in the balance" });

const stillOpen = (row: Row) => {
  if (row.closed_date) throw conflict("written_off", "This one is written off, reopen it first");
};

// ------------------------------------------------------------------ /lend-borrow-create
lendBorrow.post("/lend-borrow-create", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const direction = body.direction;
  const record = body.record_transaction ?? true;
  failOnFields({
    direction: direction === "lend" || direction === "borrow" ? null : "Direction must be lend or borrow",
    record_transaction: typeof record === "boolean" ? null : "Must be true or false",
  });
  const values = {
    name: trimmed(body.name),
    person_name: trimmed(body.person_name),
    description: trimmed(body.description),
    amount: body.amount,
    date: body.date ?? (await calendarOf(s)).today,
    due_date: body.due_date ?? null,
    paid_offset: body.paid_offset ?? 0,
  };
  check(values);
  if (record) noOffset(values.paid_offset);
  const excluded = excludedOr(body.exclude_from_pnl, true);
  await requireAccount(s, body.account_id);

  const id = newId();
  const way = direction as Direction;
  const stmts = [insertStmt(s, TABLE, { ...values, direction: way, account_id: body.account_id }, id)];
  if (record) {
    stmts.push(
      insertStmt(s, "app_transaction", {
        date: values.date,
        name: values.name,
        description: `${TEXT[way].first} ${values.person_name}`,
        amount: values.amount,
        account_id: body.account_id,
        transaction_type: FIRST[way],
        ref_type: "lend_borrow",
        ref_id: id,
        exclude_from_pnl: excluded,
      }),
    );
  }
  await runBatch(s.db, stmts, mapDbError);
  return c.json({ id }, 201);
});

// ------------------------------------------------------------------ /lend-borrow-update
// The direction and whether the money was recorded never change. The first transaction follows the record.
lendBorrow.post("/lend-borrow-update", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const found = await requireRow<Row>(s, TABLE, body.id, GONE);
  stillOpen(found);
  const keep = <T>(v: unknown, old: T) => (sent(v) ? v : old);
  const values = {
    name: sent(body.name) ? trimmed(body.name) : found.name,
    person_name: sent(body.person_name) ? trimmed(body.person_name) : found.person_name,
    description: sent(body.description) ? trimmed(body.description) : found.description,
    amount: keep(body.amount, found.amount),
    date: keep(body.date, found.date),
    // null clears the due date, left out keeps it.
    due_date: body.due_date === undefined ? found.due_date : body.due_date,
    paid_offset: keep(body.paid_offset, found.paid_offset),
  };
  check(values);
  const recorded = await s.db
    .prepare("SELECT 1 FROM app_transaction WHERE household_id = ? AND ref_type = 'lend_borrow' AND ref_id = ? AND is_active = 1 AND transaction_type = ?")
    .bind(s.hid, found.id, FIRST[found.direction])
    .first();
  if (recorded) noOffset(values.paid_offset);
  const account_id = keep(body.account_id, found.account_id);
  // null keeps the first transaction's own choice.
  const excluded = sent(body.exclude_from_pnl) ? excludedOr(body.exclude_from_pnl, true) : null;
  if (account_id !== found.account_id) await requireAccount(s, account_id);
  const { repaid } = await repaidOf(s, found.id);
  if (money((values.amount as number) - (values.paid_offset as number) - repaid) < 0) {
    throw conflict("below_repaid", "The amount cannot be less than what is already paid back");
  }

  const mine = "household_id = ? AND ref_type = 'lend_borrow' AND ref_id = ? AND is_active = 1 AND transaction_type = ?";
  await runBatch(
    s.db,
    [
      updateStmt(s, TABLE, found.id, { ...values, account_id }),
      s.db
        .prepare(`UPDATE app_transaction SET "date" = ?, name = ?, description = ?, amount = ?, account_id = ?, exclude_from_pnl = COALESCE(?, exclude_from_pnl), updated_at = ?, updated_by = ? WHERE ${mine}`)
        .bind(values.date, values.name, `${TEXT[found.direction].first} ${values.person_name}`, values.amount, account_id, excluded, s.now, s.uid, s.hid, found.id, FIRST[found.direction]),
      s.db
        .prepare(`UPDATE app_transaction SET name = ?, description = ?, updated_at = ?, updated_by = ? WHERE ${mine}`)
        .bind(values.name, `${TEXT[found.direction].back} ${values.person_name}`, s.now, s.uid, s.hid, found.id, BACK[found.direction]),
    ],
    mapDbError,
  );
  return c.json({});
});

// ------------------------------------------------------------------ /lend-borrow-delete
// Only for a mistake: refused once anything was paid back, so a delete never undoes more than the first transaction.
lendBorrow.post("/lend-borrow-delete", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const found = await requireRow<Row>(s, TABLE, body.id, GONE);
  stillOpen(found);
  const noRepayment = `NOT EXISTS (SELECT 1 FROM app_transaction WHERE household_id = ? AND ref_type = 'lend_borrow' AND ref_id = ? AND is_active = 1 AND transaction_type = ?)`;
  const off = (table: string, where: string, key: unknown[]) =>
    s.db
      .prepare(`UPDATE ${table} SET is_active = 0, updated_at = ?, updated_by = ? WHERE household_id = ? AND ${where} AND is_active = 1 AND ${noRepayment}`)
      .bind(s.now, s.uid, s.hid, ...key, s.hid, found.id, BACK[found.direction]);
  const [saved] = await runBatch(
    s.db,
    [off(TABLE, "id = ?", [found.id]), off("app_transaction", "ref_type = 'lend_borrow' AND ref_id = ?", [found.id])],
    mapDbError,
  );
  if (!saved!.meta.changes) throw conflict("has_repayments", "Something was already paid back, write it off instead");
  return c.json({});
});

// ------------------------------------------------------------------ /lend-borrow-pay
lendBorrow.post("/lend-borrow-pay", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const found = await requireRow<Row>(s, TABLE, body.id, GONE);
  stillOpen(found);
  const date = body.date ?? (await calendarOf(s)).today;
  const accountId = body.account_id ?? found.account_id;
  failOnFields({
    amount: isMoney(body.amount, 0.01) ? null : "Amount must be more than 0, with at most 2 decimals",
    date: isRealDate(date) ? null : "Date must be YYYY-MM-DD",
  });
  await requireAccount(s, accountId);
  const excluded = excludedOr(body.exclude_from_pnl, true);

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
          description: `${TEXT[found.direction].back} ${found.person_name}`,
          amount: body.amount,
          account_id: accountId,
          transaction_type: BACK[found.direction],
          ref_type: "lend_borrow",
          ref_id: found.id,
          exclude_from_pnl: excluded,
        },
        `EXISTS (SELECT 1 FROM ${TABLE} l WHERE l.household_id = ? AND l.id = ? AND l.is_active = 1 AND l.closed_date IS NULL AND ${LEND_BORROW_REMAINING} >= ?)`,
        [s.hid, found.id, body.amount],
      ),
    ],
    mapDbError,
  );
  if (!saved!.meta.changes) throw conflict("over_remaining", "More than the remaining amount");
  return c.json({ id }, 201);
});

// ------------------------------------------------------------------ /lend-borrow-write-off and /lend-borrow-reopen
// Neither touches a transaction, so no balance moves.
lendBorrow.post("/lend-borrow-write-off", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const found = await requireRow<Row>(s, TABLE, body.id, GONE);
  stillOpen(found);
  if ((await repaidOf(s, found.id)).remaining <= 0) throw conflict("settled", "This one is already settled");
  await runBatch(s.db, [updateStmt(s, TABLE, found.id, { closed_date: (await calendarOf(s)).today })], mapDbError);
  return c.json({});
});

lendBorrow.post("/lend-borrow-reopen", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const found = await requireRow<Row>(s, TABLE, body.id, GONE);
  if (!found.closed_date) throw conflict("not_written_off", "This one is not written off");
  await runBatch(s.db, [updateStmt(s, TABLE, found.id, { closed_date: null })], mapDbError);
  return c.json({});
});

// ------------------------------------------------------------------ /lend-borrow-list
// Open ones first (soonest due date first, no due date last), then settled and written off, newest first.
lendBorrow.post("/lend-borrow-list", requireAuth, async (c) => {
  await readBody(c, true);
  const s = scope(c);
  const { today } = await calendarOf(s);
  const [records, moves] = await Promise.all([
    s.db
      .prepare(
        `SELECT l.id, l.direction, l.name, l.person_name, l.description, l.amount, l."date", l.due_date, l.paid_offset, l.account_id, l.closed_date,
                a.name AS account_name, ${REPAID} AS repaid_here
         FROM ${TABLE} l
         JOIN app_financial_account a ON a.household_id = l.household_id AND a.id = l.account_id
         WHERE l.household_id = ? AND l.is_active = 1
         ORDER BY l."date" DESC, l.created_at DESC, l.id`,
      )
      .bind(s.hid)
      .all<Row & { account_name: string; repaid_here: number }>(),
    s.db
      .prepare(
        `SELECT t.id, t.ref_id, t.transaction_type, t."date", t.amount, t.exclude_from_pnl, a.name AS account_name
         FROM app_transaction t
         JOIN app_financial_account a ON a.household_id = t.household_id AND a.id = t.account_id
         WHERE t.household_id = ? AND t.ref_type = 'lend_borrow' AND t.is_active = 1
         ORDER BY t."date" DESC, t.created_at DESC, t.id`,
      )
      .bind(s.hid)
      .all<{ id: string; ref_id: string; transaction_type: string; date: string; amount: number; exclude_from_pnl: number; account_name: string }>(),
  ]);

  const rows = records.results.map(({ repaid_here, ...r }) => {
    const paid = money(r.paid_offset + repaid_here);
    const remaining = money(r.amount - paid);
    const state = r.closed_date ? "written_off" : remaining <= 0 ? "settled" : "open";
    const mine = moves.results.filter((m) => m.ref_id === r.id);
    const first = mine.find((m) => m.transaction_type === FIRST[r.direction]);
    return {
      ...r,
      paid,
      remaining,
      state,
      overdue: state === "open" && r.due_date !== null && r.due_date < today,
      recorded: !!first,
      // The first transaction's choice; repayments each have their own.
      exclude_from_pnl: first?.exclude_from_pnl !== 0,
      payments: mine
        .filter((m) => m.transaction_type === BACK[r.direction])
        .map((m) => ({ id: m.id, date: m.date, amount: m.amount, account_name: m.account_name })),
    };
  });
  const due = (r: (typeof rows)[number]) => r.due_date ?? "9999-99-99";
  const open = rows.filter((r) => r.state === "open").sort((a, b) => due(a).localeCompare(due(b)));
  return c.json({ records: [...open, ...rows.filter((r) => r.state !== "open")] });
});
