import { Hono } from "hono";
import type { AppEnv } from "../lib/http";
import { readBody } from "../lib/body";
import { forbidden } from "../lib/errors";
import { requireAuth } from "../lib/auth";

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
