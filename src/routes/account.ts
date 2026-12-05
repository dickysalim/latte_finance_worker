import { Hono } from "hono";
import type { AppEnv } from "../lib/http";
import { readBody } from "../lib/body";
import { conflict, forbidden, mapDbError, notFound } from "../lib/errors";
import { requireAuth } from "../lib/auth";
import { newId } from "../lib/crypto";
import { runBatch } from "../lib/accounts";
import { failOnFields, requiredString, isMoney } from "../lib/validate";
import { isRealDate, todayIn } from "../lib/dates";
import { ACCOUNT_ICON_SQL, isAccountIcon } from "../lib/icons";
import { LEND_BORROW_REMAINING } from "./lend-borrow";

export const account = new Hono<AppEnv>();

type AccountRow = {
  id: string;
  name: string;
  type: "bank_account" | "saving_account" | "credit_card";
  target_saving: number | null;
  credit_limit: number | null;
  bill_day: number | null;
  balance: number;
  is_active: number;
  icon: string;
};

// balance = active transactions: initial, income, adjust_up, transfer_in, debt_in add; expense, adjust_down, transfer_out, debt_out subtract.
// On a credit card the initial row is what was already spent, so it subtracts too.
/** SQL for the balance of the account `a`. */
export const BALANCE_SQL = `ROUND(COALESCE((SELECT SUM(CASE WHEN t.transaction_type IN ('income', 'adjust_up', 'transfer_in', 'debt_in') OR (t.transaction_type = 'initial' AND a.type <> 'credit_card') THEN t.amount ELSE -t.amount END)
                      FROM app_transaction t
                      WHERE t.household_id = a.household_id AND t.account_id = a.id AND t.is_active = 1), 0), 2)`;

// ------------------------------------------------------------------ /account-list
account.post("/account-list", requireAuth, async (c) => {
  const body = await readBody(c, true);
  const hid = c.get("auth").hid;
  if (!hid) throw forbidden("Please complete first login first");
  const includeDeleted = body.include_deleted === true;
  const result = await c.env.DB.prepare(
    `SELECT a.id, a.name, a.type, a.target_saving, a.credit_limit, a.bill_day, a.is_active, ${ACCOUNT_ICON_SQL} AS icon,
            ${BALANCE_SQL} AS balance
     FROM app_financial_account a
     WHERE a.household_id = ? AND (a.is_active = 1 OR ?)
     ORDER BY a.name COLLATE NOCASE, a.id`,
  )
    .bind(hid, includeDeleted ? 1 : 0)
    .all<AccountRow>();
  return c.json({ accounts: result.results.map((a) => ({ ...a, is_active: a.is_active === 1 })) });
});

// ------------------------------------------------------------------ /account-changes
// What the active accounts gained or lost on each date from `from` on, savings apart, with the signs of /account-list.
// Opening balances are left out: adding an account is not a gain.
account.post("/account-changes", requireAuth, async (c) => {
  const body = await readBody(c, true);
  const hid = c.get("auth").hid;
  if (!hid) throw forbidden("Please complete first login first");
  failOnFields({ from: isRealDate(body.from) ? null : "Date must be YYYY-MM-DD" });
  const result = await c.env.DB.prepare(
    `SELECT t."date" AS date, a.type = 'saving_account' AS saving,
            ROUND(SUM(CASE WHEN t.transaction_type IN ('income', 'adjust_up', 'transfer_in', 'debt_in') THEN t.amount ELSE -t.amount END), 2) AS change
     FROM app_transaction t JOIN app_financial_account a ON a.household_id = t.household_id AND a.id = t.account_id
     WHERE t.household_id = ? AND t.is_active = 1 AND a.is_active = 1 AND t.transaction_type <> 'initial' AND t."date" >= ?
     GROUP BY t."date", saving
     ORDER BY t."date", saving`,
  )
    .bind(hid, body.from)
    .all<{ date: string; saving: number; change: number }>();
  return c.json({ changes: result.results.map((r) => ({ ...r, saving: r.saving === 1 })) });
});

const TYPES = ["bank_account", "saving_account", "credit_card"] as const;
const isWhole = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;

// ------------------------------------------------------------------ /account-create
account.post("/account-create", requireAuth, async (c) => {
  const body = await readBody(c);
  const { uid, hid } = c.get("auth");
  if (!hid) throw forbidden("Please complete first login first");
  const db = c.env.DB;
  const now = c.get("deps").now();

  const name = typeof body.name === "string" ? body.name.trim() : "";
  const type = TYPES.find((t) => t === body.type);
  const sent = (k: string) => body[k] !== undefined && body[k] !== null;
  failOnFields({
    name: name.length >= 1 && name.length <= 60 ? null : "Name must be 1 to 60 characters",
    type: type ? null : "Type must be bank_account, saving_account or credit_card",
    target_saving: type === "saving_account" ? (isMoney(body.target_saving, 0) ? null : "Target must be 0 or more, with at most 2 decimals") : sent("target_saving") ? "Only a saving account has a target" : null,
    credit_limit: type === "credit_card" ? (isMoney(body.credit_limit, 0.01) ? null : "Limit must be more than 0, with at most 2 decimals") : sent("credit_limit") ? "Only a credit card has a limit" : null,
    bill_day: type === "credit_card" ? (isWhole(body.bill_day, 0, 31) ? null : "Bill day must be 0 to 31") : sent("bill_day") ? "Only a credit card has a bill day" : null,
    icon: !sent("icon") || isAccountIcon(body.icon) ? null : "Unknown icon",
    opening_balance: !sent("opening_balance") || isMoney(body.opening_balance, 0) ? null : "Opening balance must be 0 or more, with at most 2 decimals",
  });

  const taken = await db
    .prepare("SELECT 1 FROM app_financial_account WHERE household_id = ? AND is_active = 1 AND name = ? COLLATE NOCASE")
    .bind(hid, name)
    .first();
  if (taken) throw conflict("account_name_taken", "Account name already used");

  const id = newId();
  const stmts = [
    db
      .prepare(
        `INSERT INTO app_financial_account (id, created_at, created_by, household_id, is_active, updated_at, updated_by, name, type, target_saving, credit_limit, bill_day, icon)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id, now, uid, hid, now, uid, name, type,
        type === "saving_account" ? body.target_saving : null,
        type === "credit_card" ? body.credit_limit : null,
        type === "credit_card" ? body.bill_day : null,
        sent("icon") ? body.icon : null,
      ),
  ];
  const opening = sent("opening_balance") ? (body.opening_balance as number) : 0;
  if (opening > 0) {
    const tz = await db
      .prepare("SELECT timezone FROM app_household_setting WHERE household_id = ?")
      .bind(hid)
      .first<{ timezone: string }>();
    stmts.push(
      db
        .prepare(
          `INSERT INTO app_transaction (id, created_at, created_by, household_id, is_active, updated_at, updated_by, "date", name, description, amount, category_id, account_id,
             created_via_solms, installment_term, transaction_type, transfer_id, ref_type, ref_id, flagged, exclude_from_pnl)
           VALUES (?, ?, ?, ?, 1, ?, ?, ?, 'Opening balance', '', ?, NULL, ?, 0, 0, 'initial', '-', 'no_ref', '-', 0, 1)`,
        )
        .bind(newId(), now, uid, hid, now, uid, todayIn(tz?.timezone ?? "Asia/Jakarta", now), opening, id),
    );
  }
  await runBatch(db, stmts, mapDbError);
  return c.json({ id }, 201);
});

// ------------------------------------------------------------------ /account-update
account.post("/account-update", requireAuth, async (c) => {
  const body = await readBody(c);
  const { uid, hid } = c.get("auth");
  if (!hid) throw forbidden("Please complete first login first");
  failOnFields({ id: requiredString(body.id, "Account is required") });
  const db = c.env.DB;
  const found = await db
    .prepare("SELECT type FROM app_financial_account WHERE household_id = ? AND id = ? AND is_active = 1")
    .bind(hid, body.id)
    .first<{ type: AccountRow["type"] }>();
  if (!found) throw notFound("Account not found");
  const { type } = found;

  const sent = (k: string) => body[k] !== undefined && body[k] !== null;
  if (sent("type") && body.type !== type) throw conflict("account_type_fixed", "Account type cannot change");
  const name = typeof body.name === "string" ? body.name.trim() : "";
  failOnFields({
    name: !sent("name") || (name.length >= 1 && name.length <= 60) ? null : "Name must be 1 to 60 characters",
    icon: !sent("icon") || isAccountIcon(body.icon) ? null : "Unknown icon",
    target_saving: !sent("target_saving") ? null : type !== "saving_account" ? "Only a saving account has a target" : isMoney(body.target_saving, 0) ? null : "Target must be 0 or more, with at most 2 decimals",
    credit_limit: !sent("credit_limit") ? null : type !== "credit_card" ? "Only a credit card has a limit" : isMoney(body.credit_limit, 0.01) ? null : "Limit must be more than 0, with at most 2 decimals",
    bill_day: !sent("bill_day") ? null : type !== "credit_card" ? "Only a credit card has a bill day" : isWhole(body.bill_day, 0, 31) ? null : "Bill day must be 0 to 31",
  });

  if (sent("name")) {
    const taken = await db
      .prepare("SELECT 1 FROM app_financial_account WHERE household_id = ? AND is_active = 1 AND id <> ? AND name = ? COLLATE NOCASE")
      .bind(hid, body.id, name)
      .first();
    if (taken) throw conflict("account_name_taken", "Account name already used");
  }

  const columns = (["name", "icon", "target_saving", "credit_limit", "bill_day"] as const).filter(sent);
  if (columns.length === 0) return c.json({});
  await runBatch(
    db,
    [
      db
        .prepare(`UPDATE app_financial_account SET ${columns.map((k) => `${k} = ?`).join(", ")}, updated_at = ?, updated_by = ? WHERE household_id = ? AND id = ?`)
        .bind(...columns.map((k) => (k === "name" ? name : body[k])), c.get("deps").now(), uid, hid, body.id),
    ],
    mapDbError,
  );
  return c.json({});
});

// ------------------------------------------------------------------ /account-delete
// Inactivates the account. Its transactions stay, so balance and history remain readable.
account.post("/account-delete", requireAuth, async (c) => {
  const body = await readBody(c);
  const { uid, hid } = c.get("auth");
  if (!hid) throw forbidden("Please complete first login first");
  failOnFields({ id: requiredString(body.id, "Account is required") });
  const db = c.env.DB;
  const found = await db
    .prepare("SELECT 1 FROM app_financial_account WHERE household_id = ? AND id = ? AND is_active = 1")
    .bind(hid, body.id)
    .first();
  if (!found) throw notFound("Account not found");
  const used = await db
    .prepare(
      `SELECT 1 FROM app_loan WHERE household_id = ?1 AND account_id = ?2 AND is_active = 1
       UNION ALL SELECT 1 FROM app_recurring_transaction WHERE household_id = ?1 AND account_id = ?2 AND is_active = 1
       UNION ALL SELECT 1 FROM app_lend_borrow l WHERE l.household_id = ?1 AND l.account_id = ?2 AND l.is_active = 1 AND l.closed_date IS NULL
         AND ${LEND_BORROW_REMAINING} > 0`,
    )
    .bind(hid, body.id)
    .first();
  if (used) throw conflict("account_in_use", "This account is used by a loan, a recurring bill or an open lend or borrow, change them first");
  await runBatch(
    db,
    [db.prepare("UPDATE app_financial_account SET is_active = 0, updated_at = ?, updated_by = ? WHERE household_id = ? AND id = ?").bind(c.get("deps").now(), uid, hid, body.id)],
    mapDbError,
  );
  return c.json({});
});
