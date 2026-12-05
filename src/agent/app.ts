// The agent/ routes: what Solms may call. They are not part of the public app. Only the agent
// worker reaches them, through a service binding to the AgentApi entrypoint, so there is no token:
// the agent names the person it is talking with, taken from the turn this worker sent it.
import { Hono } from "hono";
import { depsFor, type Deps } from "../lib/deps";
import type { AppEnv } from "../lib/http";
import { isRealDate } from "../lib/dates";
import { readBody } from "../lib/body";
import { forbidden } from "../lib/errors";
import { failOnFields } from "../lib/validate";
import { handleErrors } from "../lib/handle-errors";
import { ACCOUNT_ICON_SQL } from "../lib/icons";
import { scope } from "../lib/ledger";
import { listBudgets } from "../routes/budget";
import { listCcBills } from "../routes/cc-bill";
import { listLendBorrow } from "../routes/lend-borrow";
import { listLoans } from "../routes/loan";
import { listRecurring } from "../routes/recurring";
import { listTransactions } from "../routes/transaction";

export function createAgentApp(deps?: Deps) {
  const app = new Hono<AppEnv>();

  app.use("*", async (c, next) => {
    c.set("deps", deps ?? depsFor(c.env));
    const uid = c.req.header("x-user-id") ?? "";
    const hid = c.req.header("x-household-id") ?? "";
    const member = await c.env.DB.prepare("SELECT 1 FROM tenant_user WHERE id = ? AND household_id = ? AND is_active = 1").bind(uid, hid).first();
    if (!member) throw forbidden();
    c.set("auth", { uid, hid, sid: "agent" });
    await next();
  });

  // ---------------------------------------------------------------- /agent/accounts
  app.post("/agent/accounts", async (c) => {
    const { db, hid } = scope(c);
    const { results } = await db
      .prepare(`SELECT a.id, a.name, a.type, ${ACCOUNT_ICON_SQL} AS icon FROM app_financial_account a WHERE a.household_id = ? AND a.is_active = 1 ORDER BY a.type, a.name`)
      .bind(hid)
      .all();
    return c.json({ accounts: results });
  });

  // ---------------------------------------------------------------- /agent/categories
  app.post("/agent/categories", async (c) => {
    const { db, hid } = scope(c);
    const { results } = await db
      .prepare(
        `SELECT k.id, k.name, g.name AS "group", g.type, k.icon, g.color FROM app_transaction_category k
         JOIN app_transaction_group g ON g.household_id = k.household_id AND g.id = k.group_id
         WHERE k.household_id = ? AND k.is_active = 1 ORDER BY g.type, g.name, k.name`,
      )
      .bind(hid)
      .all();
    return c.json({ categories: results });
  });

  // ---------------------------------------------------------------- /agent/spending
  // Income and expense totals between two days, by category or by month, as the report counts them.
  app.post("/agent/spending", async (c) => {
    const body = await readBody(c, true);
    const { db, hid } = scope(c);
    const by = body.by ?? "category";
    failOnFields({
      from: isRealDate(body.from) ? null : "Date must be YYYY-MM-DD",
      to: isRealDate(body.to) && body.to >= (body.from as string) ? null : "Date must be YYYY-MM-DD, not before from",
      by: by === "category" || by === "month" ? null : "Must be category or month",
    });
    const key = by === "month" ? `substr(t."date", 1, 7) AS month` : `g.name AS "group", k.name AS category`;
    const { results } = await db
      .prepare(
        `SELECT t.transaction_type AS type, ${key}, SUM(t.amount) AS total, COUNT(*) AS count
           FROM app_transaction t
           LEFT JOIN app_transaction_category k ON k.household_id = t.household_id AND k.id = t.category_id
           LEFT JOIN app_transaction_group g ON g.household_id = k.household_id AND g.id = k.group_id
          WHERE t.household_id = ? AND t.is_active = 1 AND t.exclude_from_pnl = 0 AND t.transaction_type IN ('expense', 'income')
            AND t."date" >= ? AND t."date" <= ?
          GROUP BY 1, 2${by === "month" ? "" : ", 3"} ORDER BY 1, total DESC`,
      )
      .bind(hid, body.from, body.to)
      .all();
    return c.json({ from: body.from, to: body.to, totals: results });
  });

  // The same lists as the app's own routes. Solms saves nothing: it proposes, and /solms-confirm saves.
  app.post("/agent/budgets", listBudgets);
  app.post("/agent/recurring", listRecurring);
  app.post("/agent/loans", listLoans);
  app.post("/agent/lend-borrow", listLendBorrow);
  app.post("/agent/cc-bills", listCcBills);
  app.post("/agent/transactions", listTransactions);

  handleErrors(app);
  return app;
}
