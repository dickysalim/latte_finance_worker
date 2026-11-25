import { describe, expect, it } from "vitest";
import { insertTransaction, row, run, seedAccount, seedCard } from "./helpers";
import { makeHarness } from "./flow";

const { api, newHouseholdUser } = makeHarness();
const email = () => `acc-${crypto.randomUUID().slice(0, 8)}@example.com`;
const uname = () => `acc${crypto.randomUUID().slice(0, 6)}`;

describe("/account-list", () => {
  it("needs a login", async () => {
    expect((await api("/account-list", {})).status).toBe(401);
  });

  it("lists the household's active accounts by name, with balances", async () => {
    const u = await newHouseholdUser(email(), uname());
    const c = { hh: u.household, owner: u.id };
    const bank = await seedAccount(c, { name: "Bank B", type: "bank_account" });
    const card = await seedCard(c);
    await run("UPDATE app_financial_account SET name = 'Card A' WHERE id = ?", card);
    await insertTransaction(c, { account_id: bank, transaction_type: "initial", amount: 1000, exclude_from_pnl: 1 });
    await insertTransaction(c, { account_id: bank, transaction_type: "adjust_up", amount: 500 });
    await insertTransaction(c, { account_id: bank, transaction_type: "adjust_down", amount: 200 });
    const res = await api("/account-list", {}, { token: u.access });
    expect(res.status).toBe(200);
    expect(res.json.accounts.map((a: any) => a.name)).toEqual(["Bank B", "Card A"]);
    expect(res.json.accounts[0]).toMatchObject({ type: "bank_account", balance: 1300, credit_limit: null });
    expect(res.json.accounts[1]).toMatchObject({ type: "credit_card", credit_limit: 5000000, bill_day: 15, balance: 0, is_active: true });
  });

  it("hides deleted accounts unless asked, and never shows another household's", async () => {
    const u = await newHouseholdUser(email(), uname());
    const other = await newHouseholdUser(email(), uname());
    const gone = await seedAccount({ hh: u.household, owner: u.id }, { name: "Gone" });
    await seedAccount({ hh: other.household, owner: other.id }, { name: "Theirs" });
    await run("UPDATE app_financial_account SET is_active = 0 WHERE id = ?", gone);
    const names = async (body: object) => (await api("/account-list", body, { token: u.access })).json.accounts.map((a: any) => a.name);
    expect(await names({})).toEqual([]);
    expect(await names({ include_deleted: true })).toEqual(["Gone"]);
    expect(await row("SELECT 1 FROM app_financial_account WHERE name = 'Theirs'")).not.toBeNull();
  });
});
