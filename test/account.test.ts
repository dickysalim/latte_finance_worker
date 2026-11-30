import { describe, expect, it } from "vitest";
import { insertTransaction, row, run, seedAccount, seedCard, uid } from "./helpers";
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

describe("/account-changes", () => {
  it("sums each date's changes, savings apart, without opening balances or other households", async () => {
    const u = await newHouseholdUser(email(), uname());
    const other = await newHouseholdUser(email(), uname());
    const c = { hh: u.household, owner: u.id };
    const bank = await seedAccount(c, { name: "Bank", type: "bank_account" });
    const save = uid();
    await run(
      "INSERT INTO app_financial_account (id, created_by, household_id, updated_by, name, type, target_saving) VALUES (?, ?, ?, ?, 'Save', 'saving_account', 0)",
      save, c.owner, c.hh, c.owner,
    );
    const theirs = { hh: other.household, owner: other.id };
    await insertTransaction(theirs, { account_id: await seedAccount(theirs, { name: "Theirs" }), transaction_type: "adjust_up", amount: 9, date: "2026-03-02" });
    await insertTransaction(c, { account_id: bank, transaction_type: "initial", amount: 1000, exclude_from_pnl: 1, date: "2026-03-02" });
    await insertTransaction(c, { account_id: bank, transaction_type: "adjust_up", amount: 500, date: "2026-02-28" });
    await insertTransaction(c, { account_id: bank, transaction_type: "adjust_up", amount: 300, date: "2026-03-02" });
    await insertTransaction(c, { account_id: bank, transaction_type: "adjust_down", amount: 100, date: "2026-03-02" });
    await insertTransaction(c, { account_id: save, transaction_type: "adjust_down", amount: 50, date: "2026-03-02" });
    const res = await api("/account-changes", { from: "2026-03-01" }, { token: u.access });
    expect(res.status).toBe(200);
    expect(res.json.changes).toEqual([
      { date: "2026-03-02", saving: false, change: 200 },
      { date: "2026-03-02", saving: true, change: -50 },
    ]);
  });

  it("needs a login and a date", async () => {
    expect((await api("/account-changes", { from: "2026-03-01" })).status).toBe(401);
    const u = await newHouseholdUser(email(), uname());
    expect((await api("/account-changes", {}, { token: u.access })).status).toBe(422);
  });
});

describe("/account-create", () => {
  const create = (token: string, body: object) => api("/account-create", body, { token });

  it("creates each type with only its own fields, and keeps the name's case", async () => {
    const u = await newHouseholdUser(email(), uname());
    const bank = await create(u.access, { name: "  Main Bank ", type: "bank_account" });
    expect(bank.status).toBe(201);
    expect(await row("SELECT name, type, credit_limit, bill_day, target_saving, created_by FROM app_financial_account WHERE id = ?", bank.json.id)).toEqual({
      name: "Main Bank", type: "bank_account", credit_limit: null, bill_day: null, target_saving: null, created_by: u.id,
    });
    const card = await create(u.access, { name: "Card", type: "credit_card", credit_limit: 5000000, bill_day: 0 });
    expect(card.status).toBe(201);
    expect((await row("SELECT credit_limit l, bill_day d FROM app_financial_account WHERE id = ?", card.json.id))).toEqual({ l: 5000000, d: 0 });
    const save = await create(u.access, { name: "Rainy", type: "saving_account", target_saving: 0 });
    expect(save.status).toBe(201);
    expect((await row("SELECT target_saving t FROM app_financial_account WHERE id = ?", save.json.id))!.t).toBe(0);
  });

  it("an opening balance becomes an initial transaction outside profit and loss; zero makes none", async () => {
    const u = await newHouseholdUser(email(), uname());
    const a = await create(u.access, { name: "With money", type: "bank_account", opening_balance: 750000 });
    expect(await row("SELECT name, amount, transaction_type t, category_id c, exclude_from_pnl x, created_by FROM app_transaction WHERE account_id = ?", a.json.id)).toEqual({
      name: "Opening balance", amount: 750000, t: "initial", c: null, x: 1, created_by: u.id,
    });
    const list = await api("/account-list", {}, { token: u.access });
    expect(list.json.accounts.find((x: any) => x.id === a.json.id).balance).toBe(750000);
    const z = await create(u.access, { name: "Empty", type: "bank_account", opening_balance: 0 });
    expect((await row("SELECT COUNT(*) n FROM app_transaction WHERE account_id = ?", z.json.id))!.n).toBe(0);
  });

  it("refuses bad input with the fields named", async () => {
    const u = await newHouseholdUser(email(), uname());
    const bad = async (body: object, field: string) => {
      const r = await create(u.access, body);
      expect(r.status).toBe(422);
      expect(Object.keys(r.json.error.fields)).toContain(field);
    };
    await bad({ name: "", type: "bank_account" }, "name");
    await bad({ name: "x".repeat(61), type: "bank_account" }, "name");
    await bad({ name: "A", type: "wallet" }, "type");
    await bad({ name: "A", type: "saving_account" }, "target_saving");
    await bad({ name: "A", type: "bank_account", target_saving: 5 }, "target_saving");
    await bad({ name: "A", type: "credit_card", bill_day: 5 }, "credit_limit");
    await bad({ name: "A", type: "credit_card", credit_limit: 0, bill_day: 5 }, "credit_limit");
    await bad({ name: "A", type: "credit_card", credit_limit: 10, bill_day: 32 }, "bill_day");
    await bad({ name: "A", type: "bank_account", credit_limit: 10 }, "credit_limit");
    await bad({ name: "A", type: "bank_account", opening_balance: -1 }, "opening_balance");
  });

  it("refuses a name an active account already has, ignoring case, but allows it after a delete", async () => {
    const u = await newHouseholdUser(email(), uname());
    const first = await create(u.access, { name: "Main", type: "bank_account" });
    const dup = await create(u.access, { name: "MAIN", type: "saving_account", target_saving: 0 });
    expect(dup.status).toBe(409);
    expect(dup.json.error.message).toBe("Account name already used");
    await run("UPDATE app_financial_account SET is_active = 0 WHERE id = ?", first.json.id);
    expect((await create(u.access, { name: "Main", type: "bank_account" })).status).toBe(201);
  });

  it("needs a login", async () => {
    expect((await api("/account-create", { name: "A", type: "bank_account" })).status).toBe(401);
  });
});
