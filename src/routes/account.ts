import { Hono } from "hono";
import type { AppEnv } from "../lib/http";
import { readBody } from "../lib/body";
import { conflict, forbidden, mapDbError } from "../lib/errors";
import { requireAuth } from "../lib/auth";
import { newId } from "../lib/crypto";
import { runBatch } from "../lib/accounts";
import { failOnFields } from "../lib/validate";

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
};

// ------------------------------------------------------------------ /account-list
// balance = active transactions: initial, income, adjust_up, transfer_in add; expense, adjust_down, transfer_out subtract.
account.post("/account-list", requireAuth, async (c) => {
  const body = await readBody(c, true);
  const hid = c.get("auth").hid;
  if (!hid) throw forbidden("Please complete first login first");
  const includeDeleted = body.include_deleted === true;
  const result = await c.env.DB.prepare(
    `SELECT a.id, a.name, a.type, a.target_saving, a.credit_limit, a.bill_day, a.is_active,
            COALESCE((SELECT SUM(CASE WHEN t.transaction_type IN ('initial', 'income', 'adjust_up', 'transfer_in') THEN t.amount ELSE -t.amount END)
                      FROM app_transaction t
                      WHERE t.household_id = a.household_id AND t.account_id = a.id AND t.is_active = 1), 0) AS balance
     FROM app_financial_account a
     WHERE a.household_id = ? AND (a.is_active = 1 OR ?)
     ORDER BY a.name COLLATE NOCASE, a.id`,
  )
    .bind(hid, includeDeleted ? 1 : 0)
    .all<AccountRow>();
  return c.json({ accounts: result.results.map((a) => ({ ...a, is_active: a.is_active === 1 })) });
});

const TYPES = ["bank_account", "saving_account", "credit_card"] as const;
const isWhole = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;

/** Today's date (YYYY-MM-DD) in the household's time zone, never UTC. */
const todayIn = (timezone: string, nowSeconds: number): string => {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(nowSeconds * 1000);
  } catch {
    return todayIn("Asia/Jakarta", nowSeconds);
  }
};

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
    target_saving: type === "saving_account" ? (isWhole(body.target_saving, 0) ? null : "Target must be a whole number, 0 or more") : sent("target_saving") ? "Only a saving account has a target" : null,
    credit_limit: type === "credit_card" ? (isWhole(body.credit_limit, 1) ? null : "Limit must be more than 0") : sent("credit_limit") ? "Only a credit card has a limit" : null,
    bill_day: type === "credit_card" ? (isWhole(body.bill_day, 0, 31) ? null : "Bill day must be 0 to 31") : sent("bill_day") ? "Only a credit card has a bill day" : null,
    opening_balance: !sent("opening_balance") || isWhole(body.opening_balance, 0) ? null : "Opening balance must be a whole number, 0 or more",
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
        `INSERT INTO app_financial_account (id, created_at, created_by, household_id, is_active, updated_at, updated_by, name, type, target_saving, credit_limit, bill_day)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id, now, uid, hid, now, uid, name, type,
        type === "saving_account" ? body.target_saving : null,
        type === "credit_card" ? body.credit_limit : null,
        type === "credit_card" ? body.bill_day : null,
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
