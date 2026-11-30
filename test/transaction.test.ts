import { describe, expect, it } from "vitest";
import { rows } from "./helpers";
import { makeHarness } from "./flow";

const { api, newHouseholdUser } = makeHarness();
const user = () => newHouseholdUser(`tx-${crypto.randomUUID().slice(0, 8)}@example.com`, `tx${crypto.randomUUID().slice(0, 6)}`);

async function setup() {
  const u = await user();
  const token = u.access;
  const make = async (body: object) => (await api("/account-create", body, { token })).json.id as string;
  const bank = await make({ name: "Bank", type: "bank_account", opening_balance: 1000 });
  const card = await make({ name: "Card", type: "credit_card", credit_limit: 5000, bill_day: 0 });
  const { groups } = (await api("/category-list", {}, { token })).json;
  const category = (type: string) => groups.find((g: any) => g.type === type).categories[0].id as string;
  const post = (path: string, body: object) => api(path, body, { token });
  const balance = async (id: string) => (await post("/account-list", {})).json.accounts.find((a: any) => a.id === id).balance;
  const base = { date: "2026-01-15", name: "Lunch", amount: 100 };
  return { bank, card, category, post, balance, base };
}

describe("/transaction-create", () => {
  it("saves an expense and an income and moves the balance", async () => {
    const t = await setup();
    const expense = { ...t.base, type: "expense", category_id: t.category("expense"), account_id: t.bank };
    expect((await t.post("/transaction-create", expense)).status).toBe(201);
    expect((await t.post("/transaction-create", { ...t.base, type: "income", amount: 30, category_id: t.category("income"), account_id: t.bank })).status).toBe(201);
    expect(await t.balance(t.bank)).toBe(930);
    expect((await t.post("/transaction-create", { ...expense, account_id: t.card, installment_term: 6 })).status).toBe(201);
    expect(await t.balance(t.card)).toBe(-100);
  });

  it("refuses bad input, a wrong category, installments without a card and another household's account", async () => {
    const t = await setup();
    const other = await setup();
    const expense = { ...t.base, type: "expense", category_id: t.category("expense"), account_id: t.bank };
    for (const body of [{ type: "transfer_in" }, { name: " " }, { amount: 0 }, { date: "2026-02-30" }, { installment_term: -1 }, { flagged: "yes" }]) {
      expect((await t.post("/transaction-create", { ...expense, ...body })).status).toBe(422);
    }
    expect((await t.post("/transaction-create", { ...expense, category_id: t.category("income") })).json.error.message).toBe("Category does not match the type");
    expect((await t.post("/transaction-create", { ...expense, installment_term: 3 })).json.error.message).toBe("Installments need a credit card");
    expect((await t.post("/transaction-create", { ...expense, account_id: other.bank })).status).toBe(404);
    expect((await t.post("/transaction-create", { ...expense, category_id: other.category("expense") })).status).toBe(404);
  });
});

describe("/transfer-create", () => {
  it("saves two rows with one transfer id and refuses the same account twice", async () => {
    const t = await setup();
    const res = await t.post("/transfer-create", { ...t.base, from_account_id: t.bank, to_account_id: t.card });
    expect(res.status).toBe(201);
    expect(await t.balance(t.bank)).toBe(900);
    expect(await t.balance(t.card)).toBe(100);
    expect(await rows("SELECT transaction_type FROM app_transaction WHERE transfer_id = ? ORDER BY transaction_type", res.json.id)).toHaveLength(2);
    expect((await t.post("/transfer-create", { ...t.base, from_account_id: t.bank, to_account_id: t.bank })).json.error.message).toBe("Choose two different accounts");
  });
});

describe("/transaction-list", () => {
  it("lists newest first, one line per transfer, without opening balances, and only this household", async () => {
    const t = await setup();
    const other = await setup();
    await t.post("/transaction-create", { ...t.base, date: "2026-01-10", type: "expense", category_id: t.category("expense"), account_id: t.bank });
    await t.post("/transfer-create", { ...t.base, name: "Move", from_account_id: t.bank, to_account_id: t.card });
    const { json } = await t.post("/transaction-list", {});
    expect(json.total).toBe(2);
    expect(json.transactions[0]).toMatchObject({ name: "Move", type: "transfer_out", account_name: "Bank", other_account_name: "Card", category_name: null, flagged: false });
    expect(json.transactions[1]).toMatchObject({ name: "Lunch", type: "expense", other_account_name: null });
    expect(json.transactions[1].category_name).toBeTruthy();
    expect(json.transactions[0]).toMatchObject({ other_account_id: t.card, group_id: null });
    expect(json.transactions[1]).toMatchObject({ created_by: expect.any(String), group_id: expect.any(String), group_name: expect.any(String), group_icon: expect.any(String) });
    expect((await t.post("/transaction-list", { account_id: t.card })).json.transactions).toMatchObject([{ type: "transfer_in", other_account_name: "Bank" }]);
    expect((await t.post("/transaction-list", { limit: 1, offset: 1 })).json.transactions).toMatchObject([{ name: "Lunch" }]);
    expect((await t.post("/transaction-list", { limit: 0 })).status).toBe(422);
    expect((await other.post("/transaction-list", {})).json.total).toBe(0);
  });
});
