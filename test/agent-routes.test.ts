import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createAgentApp } from "../src/agent/app";
import { makeHarness } from "./flow";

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

  it("cannot save money: only the person's Confirm does", async () => {
    const { call } = await setup("agent-c@example.com", "agentc");
    for (const path of ["transaction-create", "transfer-create", "receipt-create"]) {
      expect((await agentApp.request(`/agent/${path}`, { method: "POST" }, env)).status).not.toBe(201);
    }
    expect((await call("/agent/accounts")).status).toBe(200);
  });

  it("total spending by category and by month, only for the household", async () => {
    const { u, api, call } = await setup("agent-s@example.com", "agents");
    const token = u.access;
    const bank = (await api("/account-create", { name: "Bank", type: "bank_account", opening_balance: 1000 }, { token })).json.id;
    const { groups } = (await api("/category-list", {}, { token })).json;
    const expense = groups.find((g: any) => g.type === "expense").categories[0].id;
    for (const [date, amount] of [["2026-01-05", 100], ["2026-01-20", 50], ["2026-02-03", 30]] as const) {
      expect((await api("/transaction-create", { type: "expense", date, name: "Lunch", amount, category_id: expense, account_id: bank }, { token })).status).toBe(201);
    }
    const byCategory = await call("/agent/spending", { from: "2026-01-01", to: "2026-01-31" });
    expect(byCategory.json.totals).toMatchObject([{ type: "expense", total: 150, count: 2 }]);
    const byMonth = await call("/agent/spending", { from: "2026-01-01", to: "2026-02-28", by: "month" });
    expect(byMonth.json.totals.map((r: any) => [r.month, r.total])).toEqual([["2026-01", 150], ["2026-02", 30]]);
    expect((await call("/agent/spending", { from: "2026-02-01", to: "2026-01-01" })).status).toBe(422);
    expect((await call("/agent/spending", { from: "2026-01-01", to: "2026-01-31", by: "day" })).status).toBe(422);
    const other = await setup("agent-s2@example.com", "agents2");
    expect((await other.call("/agent/spending", { from: "2026-01-01", to: "2026-01-31" })).json.totals).toEqual([]);
  });
});
