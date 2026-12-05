import { describe, expect, it } from "vitest";
import { rows, run } from "./helpers";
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

describe("/transaction-create receipt id", () => {
  it("keeps one on an expense, and refuses it on an income or when too long", async () => {
    const t = await setup();
    const expense = { ...t.base, type: "expense", category_id: t.category("expense"), account_id: t.bank };
    const { id } = (await t.post("/transaction-create", { ...expense, receipt_id: " r-9 " })).json;
    expect((await t.post("/transaction-list", { receipt_id: "r-9" })).json.transactions).toMatchObject([{ id }]);
    const income = { ...t.base, type: "income", category_id: t.category("income"), account_id: t.bank };
    expect((await t.post("/transaction-create", { ...income, receipt_id: "" })).status).toBe(201);
    expect((await t.post("/transaction-create", { ...income, receipt_id: "r-9" })).status).toBe(422);
    expect((await t.post("/transaction-create", { ...expense, receipt_id: "x".repeat(101) })).status).toBe(422);
    expect((await t.post("/transaction-create", { ...expense, receipt_id: 7 })).status).toBe(422);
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

describe("/transaction-update", () => {
  it("changes only what is sent and moves the balance with it", async () => {
    const t = await setup();
    const { id } = (await t.post("/transaction-create", { ...t.base, type: "expense", category_id: t.category("expense"), account_id: t.bank, flagged: true })).json;
    expect((await t.post("/transaction-update", { id, amount: 40, name: "Dinner" })).status).toBe(200);
    expect(await t.balance(t.bank)).toBe(960);
    expect((await t.post("/transaction-list", { id })).json.transactions).toMatchObject([{ id, name: "Dinner", created_via_solms: false, receipt_id: "-", vendor_name: "" }]);
    await run("UPDATE app_transaction SET receipt_id = 'r1' WHERE id = ?", id);
    expect((await t.post("/transaction-list", { receipt_id: "r1" })).json).toMatchObject({ total: 1, transactions: [{ id, receipt_id: "r1" }] });
    expect((await t.post("/transaction-list", { receipt_id: "r2" })).json.total).toBe(0);
    expect((await rows("SELECT name, flagged FROM app_transaction WHERE id = ?", id))[0]).toEqual({ name: "Dinner", flagged: 1 });
    expect((await t.post("/transaction-update", { id, type: "income" })).json.error.message).toBe("Type cannot change");
    expect((await t.post("/transaction-update", { id, category_id: t.category("income") })).json.error.message).toBe("Category does not match the type");
    expect((await t.post("/transaction-update", { id, installment_term: 3 })).json.error.message).toBe("Installments need a credit card");
    expect((await t.post("/transaction-update", { id, amount: 0 })).status).toBe(422);
    expect((await (await setup()).post("/transaction-update", { id, amount: 1 })).status).toBe(404);
  });

  it("sets the vendor and the receipt id, and only where they belong", async () => {
    const t = await setup();
    const { id } = (await t.post("/transaction-create", { ...t.base, type: "expense", category_id: t.category("expense"), account_id: t.bank })).json;
    const read = async () => (await rows("SELECT vendor_name, receipt_id FROM app_transaction WHERE id = ?", id))[0];
    expect((await t.post("/transaction-update", { id, vendor_name: " Corner Shop ", receipt_id: " r1 " })).status).toBe(200);
    expect(await read()).toEqual({ vendor_name: "Corner Shop", receipt_id: "r1" });
    expect((await t.post("/transaction-update", { id, vendor_name: "", receipt_id: "" })).status).toBe(200);
    expect(await read()).toEqual({ vendor_name: "", receipt_id: "-" });
    expect((await t.post("/transaction-update", { id, vendor_name: "x".repeat(101) })).status).toBe(422);
    const income = (await t.post("/transaction-create", { ...t.base, type: "income", category_id: t.category("income"), account_id: t.bank })).json.id;
    expect((await t.post("/transaction-update", { id: income, receipt_id: "r1" })).status).toBe(422);
  });

  it("changes both legs of a transfer and refuses an opening balance", async () => {
    const t = await setup();
    const { id: transferId } = (await t.post("/transfer-create", { ...t.base, from_account_id: t.bank, to_account_id: t.card })).json;
    const [leg] = await rows("SELECT id FROM app_transaction WHERE transfer_id = ? AND transaction_type = 'transfer_out'", transferId);
    expect((await t.post("/transaction-update", { id: leg!.id, amount: 250 })).status).toBe(200);
    expect(await t.balance(t.bank)).toBe(750);
    expect(await t.balance(t.card)).toBe(250);
    expect((await t.post("/transaction-update", { id: leg!.id, account_id: t.card })).json.error.message).toBe("Choose two different accounts");
    const [opening] = await rows("SELECT id FROM app_transaction WHERE account_id = ? AND transaction_type = 'initial'", t.bank);
    expect((await t.post("/transaction-update", { id: opening!.id, amount: 5 })).json.error.message).toContain("opening balance");
  });
});

describe("/transaction-delete", () => {
  it("takes both legs of a transfer, keeps an opening balance and other households' rows", async () => {
    const t = await setup();
    const { id: transferId } = (await t.post("/transfer-create", { ...t.base, from_account_id: t.bank, to_account_id: t.card })).json;
    const [leg] = await rows("SELECT id FROM app_transaction WHERE transfer_id = ? AND transaction_type = 'transfer_out'", transferId);
    expect((await (await setup()).post("/transaction-delete", { id: leg!.id })).status).toBe(404);
    expect((await t.post("/transaction-delete", { id: leg!.id })).status).toBe(200);
    expect(await t.balance(t.bank)).toBe(1000);
    expect(await t.balance(t.card)).toBe(0);
    expect((await t.post("/transaction-delete", { id: leg!.id })).status).toBe(404);
    const [opening] = await rows("SELECT id FROM app_transaction WHERE account_id = ? AND transaction_type = 'initial'", t.bank);
    expect((await t.post("/transaction-delete", { id: opening!.id })).json.error.message).toContain("opening balance");
  });
});
