// The agent/ routes: what Solms may call. They are not part of the public app. Only the agent
// worker reaches them, through a service binding to the AgentApi entrypoint, so there is no token:
// the agent names the person it is talking with, taken from the turn this worker sent it.
import { Hono } from "hono";
import { depsFor, type Deps } from "../lib/deps";
import type { AppEnv } from "../lib/http";
import { forbidden } from "../lib/errors";
import { handleErrors } from "../lib/handle-errors";
import { scope } from "../lib/ledger";
import { listBudgets } from "../routes/budget";
import { listCcBills } from "../routes/cc-bill";
import { listLendBorrow } from "../routes/lend-borrow";
import { listLoans } from "../routes/loan";
import { listRecurring } from "../routes/recurring";
import { createReceipt, createTransaction, createTransfer } from "../routes/transaction";

export function createAgentApp(deps?: Deps) {
  const app = new Hono<AppEnv>();

  app.use("*", async (c, next) => {
    c.set("deps", deps ?? depsFor(c.env));
    const uid = c.req.header("x-user-id") ?? "";
    const hid = c.req.header("x-household-id") ?? "";
    const member = await c.env.DB.prepare("SELECT 1 FROM tenant_user WHERE id = ? AND household_id = ? AND is_active = 1").bind(uid, hid).first();
    if (!member) throw forbidden();
    c.set("auth", { uid, hid, sid: "agent" });
    c.set("viaSolms", true);
    await next();
  });

  // ---------------------------------------------------------------- /agent/accounts
  app.post("/agent/accounts", async (c) => {
    const { db, hid } = scope(c);
    const { results } = await db
      .prepare("SELECT id, name, type FROM app_financial_account WHERE household_id = ? AND is_active = 1 ORDER BY type, name")
      .bind(hid)
      .all();
    return c.json({ accounts: results });
  });

  // ---------------------------------------------------------------- /agent/categories
  app.post("/agent/categories", async (c) => {
    const { db, hid } = scope(c);
    const { results } = await db
      .prepare(
        `SELECT k.id, k.name, g.name AS "group", g.type FROM app_transaction_category k
         JOIN app_transaction_group g ON g.household_id = k.household_id AND g.id = k.group_id
         WHERE k.household_id = ? AND k.is_active = 1 ORDER BY g.type, g.name, k.name`,
      )
      .bind(hid)
      .all();
    return c.json({ categories: results });
  });

  // The same lists, checks and writes as the app's own routes.
  app.post("/agent/budgets", listBudgets);
  app.post("/agent/recurring", listRecurring);
  app.post("/agent/loans", listLoans);
  app.post("/agent/lend-borrow", listLendBorrow);
  app.post("/agent/cc-bills", listCcBills);
  app.post("/agent/transaction-create", createTransaction);
  app.post("/agent/transfer-create", createTransfer);
  app.post("/agent/receipt-create", createReceipt);

  handleErrors(app);
  return app;
}
