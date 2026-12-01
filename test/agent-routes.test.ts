import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createAgentApp } from "../src/agent/app";
import { makeHarness } from "./flow";
import { row, rows } from "./helpers";

const agentApp = createAgentApp();

async function setup(email: string, username: string) {
  const { api, newHouseholdUser } = makeHarness();
  const u = await newHouseholdUser(email, username);
  const call = async (path: string, body: object = {}, who = { user: u.id, household: u.household }) => {
    const res = await agentApp.request(
      path,
      { method: "POST", headers: { "content-type": "application/json", "x-user-id": who.user, "x-household-id": who.household }, body: JSON.stringify(body) },
      env,
    );
    return { status: res.status, json: (await res.json()) as any };
  };
  return { u, api, call };
}

describe("agent/ routes", () => {
  it("are not served to the internet", async () => {
    const res = await (exports as any).default.fetch(new Request("https://api/agent/accounts", { method: "POST" }));
    expect(res.status).toBe(404);
  });

  it("refuse someone who is not in the household", async () => {
    const a = await setup("agent-a@example.com", "agenta");
    const b = await setup("agent-b@example.com", "agentb");
    expect((await a.call("/agent/accounts", {}, { user: b.u.id, household: a.u.household })).status).toBe(403);
    expect((await a.call("/agent/accounts", {}, { user: "", household: "" })).status).toBe(403);
  });

  it("read the household's budgets, recurring, loans, lend and borrow, and bills", async () => {
    const { u, call } = await setup("agent-l@example.com", "agentl");
    const lists = { budgets: "budgets", recurring: "recurring", loans: "loans", "lend-borrow": "records", "cc-bills": "bills" };
    for (const [path, key] of Object.entries(lists)) {
      const res = await call(`/agent/${path}`);
      expect([path, res.status, res.json[key]]).toEqual([path, 200, []]);
      expect((await call(`/agent/${path}`, {}, { user: u.id, household: "other" })).status).toBe(403);
    }
  });

  it("save an expense and a transfer as made by Solms, by the person speaking", async () => {
    const { u, api, call } = await setup("agent-c@example.com", "agentc");
    for (const name of ["Bank", "Cash"]) {
      expect((await api("/account-create", { name, type: "bank_account", icon: "cash" }, { token: u.access })).status).toBe(201);
    }
    const { accounts } = (await call("/agent/accounts")).json;
    const { categories } = (await call("/agent/categories")).json;
    const expense = categories.find((k: any) => k.type === "expense");

    const made = await call("/agent/transaction-create", {
      type: "expense", date: "2026-01-05", name: "Coffee", amount: 25000, category_id: expense.id, account_id: accounts[0].id,
    });
    expect(made.status).toBe(201);
    expect(await row("SELECT created_by, created_via_solms FROM app_transaction WHERE id = ?", made.json.id)).toEqual({ created_by: u.id, created_via_solms: 1 });

    const moved = await call("/agent/transfer-create", { date: "2026-01-05", name: "Top up", amount: 1000, from_account_id: accounts[0].id, to_account_id: accounts[1].id });
    expect(moved.status).toBe(201);
    expect(await rows("SELECT created_via_solms FROM app_transaction WHERE transfer_id = ?", moved.json.id)).toEqual([{ created_via_solms: 1 }, { created_via_solms: 1 }]);
  });

  it("save a receipt as one batch under one receipt id, or nothing", async () => {
    const { u, api, call } = await setup("agent-r@example.com", "agentr");
    await api("/account-create", { name: "Bank", type: "bank_account", icon: "cash" }, { token: u.access });
    const account = (await call("/agent/accounts")).json.accounts[0].id;
    const category = (await call("/agent/categories")).json.categories.find((k: any) => k.type === "expense").id;
    const item = { name: "Milk", amount: 20000, category_id: category };
    const receipt = { account_id: account, date: "2026-01-05", vendor_name: "Shop" };

    expect((await call("/agent/receipt-create", { ...receipt, items: [item, { ...item, category_id: "nope" }] })).status).toBe(404);
    expect((await call("/agent/receipt-create", { ...receipt, items: [] })).status).toBe(422);
    const made = await call("/agent/receipt-create", { ...receipt, items: [item, { ...item, name: "Tax", amount: 2000 }] });
    expect(made.status).toBe(201);
    expect(await rows("SELECT name, vendor_name, created_via_solms FROM app_transaction WHERE receipt_id = ? ORDER BY name", made.json.receipt_id)).toEqual([
      { name: "Milk", vendor_name: "Shop", created_via_solms: 1 },
      { name: "Tax", vendor_name: "Shop", created_via_solms: 1 },
    ]);
  });
});
