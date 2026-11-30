import { Hono } from "hono";
import type { AppEnv } from "../lib/http";
import { readBody } from "../lib/body";
import { conflict, forbidden, mapDbError, notFound } from "../lib/errors";
import { requireAuth } from "../lib/auth";
import { newId } from "../lib/crypto";
import { runBatch } from "../lib/accounts";
import { failOnFields, isMoney } from "../lib/validate";
import { isRealDate } from "../lib/dates";
import { categoryType, insertStmt, requireAccount, scope, sent, trimmed } from "../lib/ledger";

export const transaction = new Hono<AppEnv>();

/** The fields /transaction-create and /transfer-create share. */
function entryChecks(body: Record<string, unknown>, name: string, description: string) {
  return {
    date: isRealDate(body.date) ? null : "Date must be YYYY-MM-DD",
    name: name.length >= 1 && name.length <= 100 ? null : "Name must be 1 to 100 characters",
    description: description.length <= 500 && (!sent(body.description) || typeof body.description === "string") ? null : "Description is at most 500 characters",
    amount: isMoney(body.amount, 0.01) ? null : "Amount must be more than 0, with at most 2 decimals",
  };
}

const PLAIN = { created_via_solms: 0, installment_term: 0, transfer_id: "-", ref_type: "no_ref", ref_id: "-", flagged: 0, exclude_from_pnl: 0 };

// ------------------------------------------------------------------ /transaction-create
// An expense or an income. Transfers, adjustments and opening balances have their own routes.
transaction.post("/transaction-create", requireAuth, async (c) => {
  const body = await readBody(c);
  const s = scope(c);
  const name = trimmed(body.name);
  const description = trimmed(body.description);
  const term = body.installment_term ?? 0;
  const flagged = body.flagged ?? false;
  const excluded = body.exclude_from_pnl ?? false;
  const type = body.type;
  failOnFields({
    type: type === "expense" || type === "income" ? null : "Type must be expense or income",
    ...entryChecks(body, name, description),
    installment_term:
      Number.isInteger(term) && (term as number) >= 0 && (term === 0 || type === "expense") ? null : "Installments must be 0 or more, and only for an expense",
    flagged: typeof flagged === "boolean" ? null : "Must be true or false",
    exclude_from_pnl: typeof excluded === "boolean" ? null : "Must be true or false",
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
  };
  await runBatch(s.db, [insertStmt(s, "app_transaction", row, id)], mapDbError);
  return c.json({ id }, 201);
});

// ------------------------------------------------------------------ /transfer-create
// Exactly two rows with one transfer id, saved together.
transaction.post("/transfer-create", requireAuth, async (c) => {
  const body = await readBody(c);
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
    });
  await runBatch(s.db, [leg("transfer_out", body.from_account_id), leg("transfer_in", body.to_account_id)], mapDbError);
  return c.json({ id: transferId }, 201);
});

type ListRow = Record<string, unknown> & { flagged: number; exclude_from_pnl: number };

// ------------------------------------------------------------------ /transaction-list
// Newest first, paged. Opening balances are never listed. Without an account filter a transfer is one line (its
// outgoing leg); with one, the leg of that account is listed.
transaction.post("/transaction-list", requireAuth, async (c) => {
  const body = await readBody(c, true);
  const { db, hid } = scope(c);
  const limit = body.limit ?? 20;
  const offset = body.offset ?? 0;
  const optionalDate = (v: unknown) => (!sent(v) || isRealDate(v) ? null : "Date must be YYYY-MM-DD");
  const optionalId = (v: unknown) => (!sent(v) || typeof v === "string" ? null : "Not valid");
  failOnFields({
    from: optionalDate(body.from),
    to: optionalDate(body.to),
    account_id: optionalId(body.account_id),
    category_id: optionalId(body.category_id),
    flagged: !sent(body.flagged) || typeof body.flagged === "boolean" ? null : "Must be true or false",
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
  filter('t."date" >= ?', body.from);
  filter('t."date" <= ?', body.to);
  filter("t.account_id = ?", body.account_id);
  filter("t.category_id = ?", body.category_id);
  filter("t.flagged = ?", sent(body.flagged) ? (body.flagged ? 1 : 0) : null);
  if (!sent(body.account_id)) where.push("NOT (t.transaction_type = 'transfer_in' AND t.transfer_id <> '-')");
  const matching = `FROM app_transaction t WHERE ${where.join(" AND ")}`;

  const [page, count] = await db.batch([
    db
      .prepare(
        `SELECT t.id, t."date", t.name, t.description, t.amount, t.transaction_type AS type, t.installment_term, t.flagged, t.exclude_from_pnl,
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
  const transactions = (page!.results as ListRow[]).map((t) => ({ ...t, flagged: t.flagged === 1, exclude_from_pnl: t.exclude_from_pnl === 1 }));
  return c.json({ transactions, total: (count!.results as { n: number }[])[0]!.n });
});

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
  const excluded = body.exclude_from_pnl ?? false;
  const category = body.category_id ?? null;
  failOnFields({
    date: isRealDate(body.date) ? null : "Date must be YYYY-MM-DD",
    name: name !== null && name.length <= 100 ? null : "Name is at most 100 characters",
    description: description !== null && description.length <= 500 ? null : "Description is at most 500 characters",
    amount: isMoney(body.amount, 0.01) ? null : "Amount must be more than 0, with at most 2 decimals",
    direction: body.direction === "up" || body.direction === "down" ? null : "Direction must be up or down",
    account_id: typeof body.account_id === "string" && body.account_id !== "" ? null : "Account is required",
    exclude_from_pnl: typeof excluded === "boolean" ? null : "Must be true or false",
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
