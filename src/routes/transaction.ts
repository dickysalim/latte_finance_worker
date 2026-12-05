import { Hono } from "hono";
import type { AppEnv, Ctx } from "../lib/http";
import { readBody } from "../lib/body";
import { conflict, forbidden, mapDbError, notFound } from "../lib/errors";
import { requireAuth } from "../lib/auth";
import { newId } from "../lib/crypto";
import { runBatch } from "../lib/accounts";
import { amountError, entryNameError, failOnFields, flagError, roundMoney } from "../lib/validate";
import { isRealDate } from "../lib/dates";
import { categoryType, insertStmt, requireAccount, requireRow, scope, sent, trimmed, updateStmt, type Scope } from "../lib/ledger";
import { FIRST, LEND_BORROW_REMAINING } from "./lend-borrow";

export const transaction = new Hono<AppEnv>();

/** The fields /transaction-create and /transfer-create share. */
function entryChecks(body: Record<string, unknown>, name: string, description: string) {
  return {
    date: isRealDate(body.date) ? null : "Date must be YYYY-MM-DD",
    name: entryNameError(name),
    description: description.length <= 500 && (!sent(body.description) || typeof body.description === "string") ? null : "Description is at most 500 characters",
    amount: amountError(body.amount),
  };
}

const PLAIN = { created_via_solms: 0, installment_term: 0, transfer_id: "-", ref_type: "no_ref", ref_id: "-", flagged: 0, exclude_from_pnl: 0 };

// ------------------------------------------------------------------ /transaction-create
// An expense or an income. Transfers, adjustments and opening balances have their own routes.
export const createTransaction = async (c: Ctx) => await addTransaction(c, await readBody(c));
/** `also` is saved in the same batch: all or nothing. */
export async function addTransaction(c: Ctx, body: Record<string, unknown>, also: D1PreparedStatement[] = []) {
  const s = scope(c);
  const name = trimmed(body.name);
  const description = trimmed(body.description);
  const term = body.installment_term ?? 0;
  const flagged = body.flagged ?? false;
  const excluded = body.exclude_from_pnl ?? false;
  const type = body.type;
  // Rows with the same receipt id are one receipt. Left empty: none.
  const receipt = trimmed(body.receipt_id) || "-";
  failOnFields({
    type: type === "expense" || type === "income" ? null : "Type must be expense or income",
    receipt_id:
      (!sent(body.receipt_id) || typeof body.receipt_id === "string") && receipt.length <= 100 && (receipt === "-" || type === "expense") ? null : "At most 100 characters, and only for an expense",
    ...entryChecks(body, name, description),
    installment_term:
      Number.isInteger(term) && (term as number) >= 0 && (term === 0 || type === "expense") ? null : "Installments must be 0 or more, and only for an expense",
    flagged: flagError(flagged),
    exclude_from_pnl: flagError(excluded),
  });

  const group = await categoryType(s, body.category_id);
  if (!group) throw notFound("Category not found");
  if (group !== type) throw conflict("category_type", "Category does not match the type");
  const account = await requireAccount(s, body.account_id);
  if ((term as number) > 0 && account.type !== "credit_card") throw conflict("not_a_card", "Installments need a credit card");

  const id = newId();
  const row = {
    ...PLAIN,
    date: body.date,
    name,
    description,
    amount: body.amount,
    category_id: body.category_id,
    account_id: body.account_id,
    transaction_type: type,
    installment_term: term,
    flagged: flagged ? 1 : 0,
    exclude_from_pnl: excluded ? 1 : 0,
    receipt_id: receipt,
    created_via_solms: c.get("viaSolms") ? 1 : 0,
  };
  await runBatch(s.db, [insertStmt(s, "app_transaction", row, id), ...also], mapDbError);
  return c.json({ id }, 201);
}
transaction.post("/transaction-create", requireAuth, createTransaction);

// ------------------------------------------------------------------ /transfer-create
// Exactly two rows with one transfer id, saved together.
export const createTransfer = async (c: Ctx) => await addTransfer(c, await readBody(c));
/** `also` is saved in the same batch: all or nothing. */
export async function addTransfer(c: Ctx, body: Record<string, unknown>, also: D1PreparedStatement[] = []) {
  const s = scope(c);
  const name = trimmed(body.name);
  const description = trimmed(body.description);
  failOnFields(entryChecks(body, name, description));
  if (body.from_account_id === body.to_account_id) throw conflict("same_account", "Choose two different accounts");
  await requireAccount(s, body.from_account_id);
  await requireAccount(s, body.to_account_id);

  const transferId = newId();
  const leg = (type: "transfer_out" | "transfer_in", accountId: unknown) =>
    insertStmt(s, "app_transaction", {
      ...PLAIN,
      date: body.date,
      name,
      description,
      amount: body.amount,
      category_id: null,
      account_id: accountId,
      transaction_type: type,
      transfer_id: transferId,
      created_via_solms: c.get("viaSolms") ? 1 : 0,
    });
  await runBatch(s.db, [leg("transfer_out", body.from_account_id), leg("transfer_in", body.to_account_id), ...also], mapDbError);
  return c.json({ id: transferId }, 201);
}
transaction.post("/transfer-create", requireAuth, createTransfer);

// ------------------------------------------------------------------ receipt
// Several expenses of one receipt, saved together under one receipt id (see /solms-receipt in the design).
export const createReceipt = async (c: Ctx) => await addReceipt(c, await readBody(c));
/** `also` is saved in the same batch: all or nothing. */
export async function addReceipt(c: Ctx, body: Record<string, unknown>, also: D1PreparedStatement[] = []) {
  const s = scope(c);
  const items = Array.isArray(body.items) ? (body.items as Record<string, unknown>[]) : [];
  const vendor = trimmed(body.vendor_name);
  const rows = items.map((i) => ({ name: trimmed(i?.name), description: trimmed(i?.description), amount: i?.amount, category_id: i?.category_id }));
  failOnFields({
    date: isRealDate(body.date) ? null : "Date must be YYYY-MM-DD",
    vendor_name: vendor.length <= 100 ? null : "Vendor is at most 100 characters",
    items:
      rows.length >= 1 && rows.length <= 50 && rows.every((r) => !entryNameError(r.name) && !amountError(r.amount) && r.description.length <= 500)
        ? null
        : "1 to 50 items, each with a name of 1 to 100 characters and an amount more than 0",
  });
  await requireAccount(s, body.account_id);
  for (const categoryId of new Set(rows.map((r) => r.category_id))) {
    const group = await categoryType(s, categoryId);
    if (!group) throw notFound("Category not found");
    if (group !== "expense") throw conflict("category_type", "Category does not match the type");
  }

  const receiptId = await nextReceiptId(s, vendor, body.date as string);
  const ids = rows.map(() => newId());
  const inserts = rows.map((r, n) =>
    insertStmt(
      s,
      "app_transaction",
      { ...PLAIN, ...r, date: body.date, account_id: body.account_id, transaction_type: "expense", receipt_id: receiptId, vendor_name: vendor, created_via_solms: c.get("viaSolms") ? 1 : 0 },
      ids[n],
    ),
  );
  await runBatch(s.db, [...inserts, ...also], mapDbError);
  return c.json({ receipt_id: receiptId, ids }, 201);
}

/** The vendor in lower case with _ for spaces, the date as ddmmyy, and a count among ids that start the same: `fresh_mart_031226_1`. */
async function nextReceiptId({ db, hid }: Scope, vendor: string, date: string): Promise<string> {
  const slug = (vendor.toLowerCase().replace(/\s+/g, "_") || "receipt").slice(0, 80);
  const start = `${slug}_${date.slice(8, 10)}${date.slice(5, 7)}${date.slice(2, 4)}_`;
  // Deleted ones count too, so a number is not handed out again.
  const { results } = await db
    .prepare("SELECT DISTINCT receipt_id AS id FROM app_transaction WHERE household_id = ? AND substr(receipt_id, 1, ?) = ?")
    .bind(hid, [...start].length, start)
    .all<{ id: string }>();
  const used = results.map((r) => Number(r.id.slice(start.length))).filter(Number.isInteger);
  return `${start}${Math.max(0, ...used) + 1}`;
}

type Row = {
  id: string;
  date: string;
  name: string;
  description: string;
  amount: number;
  category_id: string | null;
  account_id: string;
  installment_term: number;
  transaction_type: string;
  transfer_id: string;
  ref_type: string;
  ref_id: string;
  flagged: number;
  exclude_from_pnl: number;
  receipt_id: string;
  vendor_name: string;
};

/** A transaction that may be changed or deleted, or a refusal. */
async function requireOwn(s: ReturnType<typeof scope>, id: unknown) {
  const found = await requireRow<Row>(s, "app_transaction", id, "Transaction not found");
  if (found.transaction_type === "initial") throw conflict("opening_balance", "An opening balance cannot be changed, adjust the balance instead");
  if (found.ref_type === "lend_borrow") {
    const record = await s.db.prepare("SELECT direction FROM app_lend_borrow WHERE household_id = ? AND id = ?").bind(s.hid, found.ref_id).first<{ direction: "lend" | "borrow" }>();
    if (record && FIRST[record.direction] === found.transaction_type) throw conflict("lend_borrow_first", "Change this in Lend & Borrow");
  }
  return found;
}

/** The most a payment on a bill or a lend and borrow record may become, or null when nothing limits it. */
async function mostFor({ db, hid }: ReturnType<typeof scope>, row: Row) {
  const sql =
    row.ref_type === "cc_bill"
      ? `SELECT ROUND(b.amount - COALESCE((SELECT SUM(t.amount) FROM app_transaction t WHERE t.household_id = b.household_id AND t.ref_type = 'cc_bill' AND t.ref_id = b.id
           AND t.is_active = 1 AND t.transaction_type = 'transfer_in'), 0), 2) AS remaining FROM app_credit_card_bill b WHERE b.household_id = ? AND b.id = ?`
      : row.ref_type === "lend_borrow"
        ? `SELECT ${LEND_BORROW_REMAINING} AS remaining FROM app_lend_borrow l WHERE l.household_id = ? AND l.id = ?`
        : null;
  if (!sql) return null;
  const found = await db.prepare(sql).bind(hid, row.ref_id).first<{ remaining: number }>();
  return roundMoney((found?.remaining ?? 0) + row.amount);
}

// ------------------------------------------------------------------ /transaction-update
// Only what is sent changes. The type never does. Both legs of a transfer share date, name, description and amount.
transaction.post("/transaction-update", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  await runBatch(s.db, await updateWrites(s, body), mapDbError);
  return c.json({});
});

/**
 * The checked writes of one update, for the caller to run. `otherAccount`, only for a transfer, moves its other leg too.
 */
async function updateWrites(s: Scope, body: Record<string, unknown>, otherAccount?: unknown) {
  const found = await requireOwn(s, body.id);
  if (sent(body.type) || sent(body.transaction_type)) throw conflict("type_fixed", "Type cannot change");

  const type = found.transaction_type;
  const plain = type === "expense" || type === "income";
  const pick = <T>(value: unknown, otherwise: T) => (sent(value) ? (value as T) : otherwise);
  const name = sent(body.name) ? trimmed(body.name) : found.name;
  const description = sent(body.description) ? trimmed(body.description) : found.description;
  const date = pick(body.date, found.date);
  const amount = pick(body.amount, found.amount);
  const term = pick(body.installment_term, found.installment_term);
  const flagged = pick<unknown>(body.flagged, found.flagged === 1);
  const excluded = pick<unknown>(body.exclude_from_pnl, found.exclude_from_pnl === 1);
  const categoryId = pick(body.category_id, found.category_id);
  const accountId = pick(body.account_id, found.account_id);
  const vendor = sent(body.vendor_name) ? trimmed(body.vendor_name) : found.vendor_name;
  // An empty receipt id takes the row off its receipt.
  const receipt = sent(body.receipt_id) ? (trimmed(body.receipt_id) === "" ? "-" : trimmed(body.receipt_id)) : found.receipt_id;
  failOnFields({
    ...entryChecks({ date, amount, description: body.description }, name, description),
    category_id: !sent(body.category_id) || plain ? null : "Only an expense or income has a category",
    installment_term:
      Number.isInteger(term) && term >= 0 && (term === 0 || type === "expense") ? null : "Installments must be 0 or more, and only for an expense",
    flagged: flagError(flagged),
    exclude_from_pnl: flagError(excluded),
    vendor_name: typeof vendor === "string" && vendor.length <= 100 && (plain || vendor === found.vendor_name) ? null : "At most 100 characters, and only for an expense or income",
    receipt_id: typeof receipt === "string" && receipt.length <= 100 && (type === "expense" || receipt === found.receipt_id) ? null : "At most 100 characters, and only for an expense",
  });

  if (categoryId !== found.category_id) {
    const group = await categoryType(s, categoryId);
    if (!group) throw notFound("Category not found");
    if (group !== type) throw conflict("category_type", "Category does not match the type");
  }
  const moved = accountId !== found.account_id;
  if (moved || term !== found.installment_term) {
    const account = await requireAccount(s, accountId);
    if (term > 0 && account.type !== "credit_card") throw conflict("not_a_card", "Installments need a credit card");
  }
  const transfer = found.transfer_id !== "-";
  if (sent(otherAccount) && (!transfer || found.ref_type !== "no_ref")) throw conflict("other_account_fixed", "Only a plain transfer can change where the money goes");
  let other: { id: string; account_id: string } | null = null;
  if (transfer && (moved || sent(otherAccount))) {
    other = await s.db
      .prepare("SELECT id, account_id FROM app_transaction WHERE household_id = ? AND transfer_id = ? AND id <> ? AND is_active = 1")
      .bind(s.hid, found.transfer_id, found.id)
      .first<{ id: string; account_id: string }>();
    if (sent(otherAccount) && other && otherAccount !== other.account_id) await requireAccount(s, otherAccount);
    if ((sent(otherAccount) ? otherAccount : other?.account_id) === accountId) throw conflict("same_account", "Choose two different accounts");
  }
  if (amount !== found.amount) {
    const most = await mostFor(s, found);
    if (most !== null && amount > most) throw conflict("over_remaining", "More than the remaining amount");
  }

  const shared = { date, name, description, amount };
  const writes = [
    updateStmt(s, "app_transaction", found.id, {
      ...shared,
      category_id: categoryId,
      account_id: accountId,
      installment_term: term,
      flagged: flagged ? 1 : 0,
      exclude_from_pnl: excluded ? 1 : 0,
      vendor_name: vendor,
      receipt_id: receipt,
    }),
  ];
  if (transfer) {
    writes.push(
      s.db
        .prepare(
          `UPDATE app_transaction SET "date" = ?, name = ?, description = ?, amount = ?, updated_at = ?, updated_by = ?
           WHERE household_id = ? AND transfer_id = ? AND id <> ? AND is_active = 1`,
        )
        .bind(date, name, description, amount, s.now, s.uid, s.hid, found.transfer_id, found.id),
    );
  }
  if (sent(otherAccount) && other) writes.push(updateStmt(s, "app_transaction", other.id, { account_id: otherAccount }));
  return writes;
}

// ------------------------------------------------------------------ a change Solms proposed
type Change = { account_id: string; updates?: (Record<string, unknown> & { other_account_id?: string })[]; removes?: string[]; adds?: Record<string, unknown>[] };

/**
 * Changes to one saved record, saved with `also` in one batch: updates, and on a receipt items taken off or added.
 * Everything is checked again here, as the record may have changed since it was proposed.
 */
export async function editTransactions(c: Ctx, payload: Record<string, unknown>, also: D1PreparedStatement[] = []) {
  const s = scope(c);
  const { updates = [], removes = [], adds = [] } = payload as Change;
  const writes: D1PreparedStatement[] = [];
  for (const { other_account_id, ...body } of updates) writes.push(...(await updateWrites(s, body, other_account_id)));
  for (const id of removes) writes.push(updateStmt(s, "app_transaction", (await requireOwn(s, id)).id, { is_active: 0 }));
  for (const item of adds) {
    const name = trimmed(item.name);
    const description = trimmed(item.description);
    failOnFields(entryChecks(item, name, description));
    if ((await categoryType(s, item.category_id)) !== "expense") throw conflict("category_type", "Category does not match the type");
    await requireAccount(s, item.account_id);
    const row = { ...PLAIN, date: item.date, name, description, amount: item.amount, category_id: item.category_id, account_id: item.account_id, transaction_type: "expense", receipt_id: item.receipt_id, vendor_name: item.vendor_name, created_via_solms: 1 };
    writes.push(insertStmt(s, "app_transaction", row));
  }
  await runBatch(s.db, [...writes, ...also], mapDbError);
  return c.json({}, 201);
}

// ------------------------------------------------------------------ /transaction-delete
// Soft delete. A database trigger takes the other leg of a transfer with it.
transaction.post("/transaction-delete", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const found = await requireOwn(s, body.id);
  await runBatch(s.db, [updateStmt(s, "app_transaction", found.id, { is_active: 0 })], mapDbError);
  return c.json({});
});

type ListRow = Record<string, unknown> & { flagged: number; exclude_from_pnl: number; created_via_solms: number };

// ------------------------------------------------------------------ /transaction-list
// Newest first, paged. Opening balances are never listed. Without an account filter a transfer is one line (its
// outgoing leg); with one, the leg of that account is listed.
transaction.post("/transaction-list", requireAuth, (c) => listTransactions(c));
export async function listTransactions(c: Ctx) {
  const body = await readBody(c, true);
  const { db, hid } = scope(c);
  const limit = body.limit ?? 20;
  const offset = body.offset ?? 0;
  const optionalDate = (v: unknown) => (!sent(v) || isRealDate(v) ? null : "Date must be YYYY-MM-DD");
  const optionalId = (v: unknown) => (!sent(v) || typeof v === "string" ? null : "Not valid");
  failOnFields({
    from: optionalDate(body.from),
    to: optionalDate(body.to),
    id: optionalId(body.id),
    account_id: optionalId(body.account_id),
    category_id: optionalId(body.category_id),
    receipt_id: optionalId(body.receipt_id),
    search: !sent(body.search) || (typeof body.search === "string" && body.search.length <= 100) ? null : "At most 100 characters",
    flagged: !sent(body.flagged) ? null : flagError(body.flagged),
    limit: Number.isInteger(limit) && (limit as number) >= 1 && (limit as number) <= 100 ? null : "Limit must be 1 to 100",
    offset: Number.isInteger(offset) && (offset as number) >= 0 ? null : "Offset must be 0 or more",
  });

  const where = ["t.household_id = ?", "t.is_active = 1", "t.transaction_type <> 'initial'"];
  const binds: unknown[] = [hid];
  const filter = (sql: string, value: unknown) => {
    if (!sent(value)) return;
    where.push(sql);
    binds.push(value);
  };
  filter("t.id = ?", body.id);
  filter('t."date" >= ?', body.from);
  filter('t."date" <= ?', body.to);
  filter("t.account_id = ?", body.account_id);
  filter("t.category_id = ?", body.category_id);
  filter("t.receipt_id = ?", body.receipt_id);
  // In the name, the shop or the description, in any case. instr, so % and _ are only letters.
  if (sent(body.search)) {
    where.push("instr(lower(t.name || ' ' || t.vendor_name || ' ' || t.description), lower(?)) > 0");
    binds.push(body.search);
  }
  filter("t.flagged = ?", sent(body.flagged) ? (body.flagged ? 1 : 0) : null);
  if (!sent(body.account_id)) where.push("NOT (t.transaction_type = 'transfer_in' AND t.transfer_id <> '-')");
  const matching = `FROM app_transaction t WHERE ${where.join(" AND ")}`;

  const [page, count] = await db.batch([
    db
      .prepare(
        `SELECT t.id, t."date", t.name, t.description, t.amount, t.transaction_type AS type, t.installment_term, t.flagged, t.exclude_from_pnl, t.created_via_solms, t.receipt_id, t.vendor_name, t.ref_type, t.created_at,
                t.category_id, CASE WHEN k.is_active = 0 THEN '(Deleted)' ELSE k.name END AS category_name, k.icon AS category_icon, g.color AS group_color,
                t.created_by, g.id AS group_id, g.name AS group_name, g.icon AS group_icon,
                (SELECT o.account_id FROM app_transaction o
                  WHERE o.household_id = t.household_id AND o.transfer_id = t.transfer_id AND t.transfer_id <> '-' AND o.id <> t.id) AS other_account_id,
                t.account_id, CASE WHEN a.is_active = 0 THEN '(Deleted)' ELSE a.name END AS account_name,
                (SELECT CASE WHEN oa.is_active = 0 THEN '(Deleted)' ELSE oa.name END
                   FROM app_transaction o JOIN app_financial_account oa ON oa.household_id = o.household_id AND oa.id = o.account_id
                  WHERE o.household_id = t.household_id AND o.transfer_id = t.transfer_id AND t.transfer_id <> '-' AND o.id <> t.id) AS other_account_name
           FROM (SELECT t.* ${matching} ORDER BY t."date" DESC, t.created_at DESC, t.id LIMIT ? OFFSET ?) t
           JOIN app_financial_account a ON a.household_id = t.household_id AND a.id = t.account_id
           LEFT JOIN app_transaction_category k ON k.household_id = t.household_id AND k.id = t.category_id
           LEFT JOIN app_transaction_group g ON g.household_id = k.household_id AND g.id = k.group_id
          ORDER BY t."date" DESC, t.created_at DESC, t.id`,
      )
      .bind(...binds, limit, offset),
    db.prepare(`SELECT COUNT(*) AS n ${matching}`).bind(...binds),
  ]);
  const transactions = (page!.results as ListRow[]).map((t) => ({ ...t, flagged: t.flagged === 1, exclude_from_pnl: t.exclude_from_pnl === 1, created_via_solms: t.created_via_solms === 1 }));
  return c.json({ transactions, total: (count!.results as { n: number }[])[0]!.n });
}

// ------------------------------------------------------------------ /adjust-create
// Fixes a balance: adjust_up adds the amount, adjust_down subtracts it.
transaction.post("/adjust-create", requireAuth, async (c) => {
  const body = await readBody(c);
  const { uid, hid } = c.get("auth");
  if (!hid) throw forbidden("Please complete first login first");
  const db = c.env.DB;
  const now = c.get("deps").now();

  // Name and description are optional; what is left empty gets a default.
  const text = (v: unknown) => (v === undefined || v === null ? "" : typeof v === "string" ? v.trim() : null);
  const name = text(body.name);
  const description = text(body.description);
  // A correction of the balance is not spending or income: hidden unless the member says otherwise.
  const excluded = body.exclude_from_pnl ?? true;
  const category = body.category_id ?? null;
  failOnFields({
    date: isRealDate(body.date) ? null : "Date must be YYYY-MM-DD",
    name: name !== null && name.length <= 100 ? null : "Name is at most 100 characters",
    description: description !== null && description.length <= 500 ? null : "Description is at most 500 characters",
    amount: amountError(body.amount),
    direction: body.direction === "up" || body.direction === "down" ? null : "Direction must be up or down",
    account_id: typeof body.account_id === "string" && body.account_id !== "" ? null : "Account is required",
    exclude_from_pnl: flagError(excluded),
    category_id: category === null || typeof category === "string" ? null : "Category is not valid",
  });

  const found = await db
    .prepare("SELECT 1 FROM app_financial_account WHERE household_id = ? AND id = ? AND is_active = 1")
    .bind(hid, body.account_id)
    .first();
  if (!found) throw notFound("Account not found");
  if (category !== null) {
    const group = await db
      .prepare(
        `SELECT g.type FROM app_transaction_category c JOIN app_transaction_group g ON g.household_id = c.household_id AND g.id = c.group_id
         WHERE c.household_id = ? AND c.id = ? AND c.is_active = 1`,
      )
      .bind(hid, category)
      .first<{ type: string }>();
    if (!group) throw notFound("Category not found");
    if (group.type !== (body.direction === "up" ? "income" : "expense")) throw conflict("category_type", "Category does not match the type");
  }

  const id = newId();
  await runBatch(
    db,
    [
      db
        .prepare(
          `INSERT INTO app_transaction (id, created_at, created_by, household_id, is_active, updated_at, updated_by, "date", name, description, amount, category_id, account_id,
             created_via_solms, installment_term, transaction_type, transfer_id, ref_type, ref_id, flagged, exclude_from_pnl)
           VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, '-', 'no_ref', '-', 0, ?)`,
        )
        .bind(id, now, uid, hid, now, uid, body.date, name || "Balance adjustment", description || "Manual balance adjustment", body.amount, category, body.account_id, body.direction === "up" ? "adjust_up" : "adjust_down", excluded ? 1 : 0),
    ],
    mapDbError,
  );
  return c.json({ id }, 201);
});
