import { describe, expect, it } from "vitest";
import { makeHarness } from "./flow";

const { api, newHouseholdUser } = makeHarness();
const email = () => `home-${crypto.randomUUID().slice(0, 8)}@example.com`;
const uname = () => `home${crypto.randomUUID().slice(0, 6)}`;

describe("/home", () => {
  it("needs a login", async () => {
    expect((await api("/home", {})).status).toBe(401);
  });

  it("answers each part as its own route does", async () => {
    const u = await newHouseholdUser(email(), uname());
    const token = { token: u.access };
    expect((await api("/account-create", { name: "Cash", type: "bank_account", opening_balance: 100000 }, token)).status).toBe(201);
    const home = await api("/home", {}, token);
    expect(home.status).toBe(200);
    const own = async (path: string, body: object = {}) => (await api(path, body, token)).json;

    expect(home.json.setting).toEqual(await own("/setting-get"));
    expect(home.json.accounts).toEqual((await own("/account-list")).accounts);
    expect(home.json.changes).toEqual((await own("/account-changes", { from: "2000-01-01" })).changes);
    expect(home.json.bills).toEqual((await own("/cc-bill-list")).bills);
    expect(home.json.recurring).toEqual((await own("/recurring-list")).recurring);
    expect(home.json.loans).toEqual((await own("/loan-list")).loans);
    expect(home.json.budgets).toEqual((await own("/budget-list")).budgets);
    expect(home.json.invites).toEqual((await own("/invites")).invites);
    expect(home.json.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(home.json.span.from <= home.json.today && home.json.today <= home.json.span.to).toBe(true);
    expect(home.json.transactions).toEqual((await own("/transaction-list", { ...home.json.span, limit: 100 })).transactions);
  });
});
