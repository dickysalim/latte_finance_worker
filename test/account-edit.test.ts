import { describe, expect, it } from "vitest";
import { row, run } from "./helpers";
import { makeHarness } from "./flow";

const { api, newHouseholdUser } = makeHarness();
const user = () => newHouseholdUser(`edit-${crypto.randomUUID().slice(0, 8)}@example.com`, `edit${crypto.randomUUID().slice(0, 6)}`);
const make = async (token: string, body: object) => (await api("/account-create", body, { token })).json.id as string;
const listed = async (token: string, id: string) => (await api("/account-list", {}, { token })).json.accounts.find((a: any) => a.id === id);

describe("account icons", () => {
  it("default by type, can be picked, and an unknown one is refused", async () => {
    const u = await user();
    const bank = await make(u.access, { name: "Bank", type: "bank_account" });
    const card = await make(u.access, { name: "Card", type: "credit_card", credit_limit: 100, bill_day: 0 });
    const save = await make(u.access, { name: "Save", type: "saving_account", target_saving: 0 });
    const picked = await make(u.access, { name: "Picked", type: "bank_account", icon: "coins" });
    const icons = await Promise.all([bank, card, save, picked].map(async (id) => (await listed(u.access, id)).icon));
    expect(icons).toEqual(["cash", "card", "money_bag", "coins"]);
    expect((await api("/account-create", { name: "X", type: "bank_account", icon: "rocket" }, { token: u.access })).status).toBe(422);
  });
});

describe("/account-update", () => {
  const update = (token: string, body: object) => api("/account-update", body, { token });

  it("changes the name, icon and the facts of the type, and leaves the rest", async () => {
    const u = await user();
    const id = await make(u.access, { name: "Card", type: "credit_card", credit_limit: 100, bill_day: 5 });
    expect((await update(u.access, { id, name: "  Visa ", icon: "wallet", credit_limit: 900 })).status).toBe(200);
    expect(await listed(u.access, id)).toMatchObject({ name: "Visa", icon: "wallet", credit_limit: 900, bill_day: 5 });
    expect((await update(u.access, { id, name: "VISA" })).status).toBe(200);
  });

  it("refuses a taken name, a type change, another type's fields and bad values", async () => {
    const u = await user();
    await make(u.access, { name: "Main", type: "bank_account" });
    const id = await make(u.access, { name: "Other", type: "bank_account" });
    expect((await update(u.access, { id, name: "main" })).json.error.message).toBe("Account name already used");
    expect((await update(u.access, { id, type: "credit_card" })).json.error.message).toBe("Account type cannot change");
    for (const body of [{ credit_limit: 5 }, { bill_day: 3 }, { target_saving: 3 }, { icon: "rocket" }, { name: " " }]) {
      expect((await update(u.access, { id, ...body })).status).toBe(422);
    }
  });

  it("never touches a deleted account or another household's", async () => {
    const u = await user();
    const other = await user();
    const theirs = await make(other.access, { name: "Theirs", type: "bank_account" });
    expect((await update(u.access, { id: theirs, name: "Mine" })).status).toBe(404);
    expect((await row("SELECT name FROM app_financial_account WHERE id = ?", theirs))!.name).toBe("Theirs");
    await run("UPDATE app_financial_account SET is_active = 0 WHERE id = ?", theirs);
    expect((await update(other.access, { id: theirs, name: "Again" })).status).toBe(404);
  });
});

describe("/adjust-create", () => {
  const adjust = (token: string, body: object) => api("/adjust-create", { date: "2026-01-15", name: "Balance adjustment", ...body }, { token });

  it("moves the balance up and down", async () => {
    const u = await user();
    const id = await make(u.access, { name: "Bank", type: "bank_account", opening_balance: 1000 });
    expect((await adjust(u.access, { account_id: id, amount: 500, direction: "up" })).status).toBe(201);
    expect((await adjust(u.access, { account_id: id, amount: 2000, direction: "down" })).status).toBe(201);
    expect((await listed(u.access, id)).balance).toBe(-500);
  });

  it("refuses bad input and another household's account", async () => {
    const u = await user();
    const other = await user();
    const id = await make(u.access, { name: "Bank", type: "bank_account" });
    for (const body of [{ amount: 0, direction: "up" }, { amount: 5, direction: "sideways" }, { amount: 5, direction: "up", date: "2026-02-30" }]) {
      expect((await adjust(u.access, { account_id: id, ...body })).status).toBe(422);
    }
    expect((await adjust(other.access, { account_id: id, amount: 5, direction: "up" })).status).toBe(404);
  });
});

describe("adjustment category", () => {
  it("lists the household's categories and takes one that matches the direction", async () => {
    const u = await user();
    const id = await make(u.access, { name: "Bank", type: "bank_account" });
    const { groups } = (await api("/category-list", {}, { token: u.access })).json;
    const first = (type: string) => groups.find((g: any) => g.type === type).categories[0].id;
    const adjust = (direction: string, category_id: string) =>
      api("/adjust-create", { date: "2026-01-15", name: "Balance adjustment", account_id: id, amount: 10, direction, category_id, exclude_from_pnl: true }, { token: u.access });

    const ok = await adjust("up", first("income"));
    expect(ok.status).toBe(201);
    expect(await row("SELECT category_id c, exclude_from_pnl x FROM app_transaction WHERE id = ?", ok.json.id)).toEqual({ c: first("income"), x: 1 });
    expect((await adjust("down", first("expense"))).status).toBe(201);
    // Left out of the totals unless the member says otherwise.
    const plain = (exclude_from_pnl?: boolean) => api("/adjust-create", { date: "2026-01-15", account_id: id, amount: 10, direction: "up", exclude_from_pnl }, { token: u.access });
    for (const [sent, stored] of [[undefined, 1], [false, 0]] as const) {
      const made = await plain(sent);
      expect(await row("SELECT exclude_from_pnl x FROM app_transaction WHERE id = ?", made.json.id)).toEqual({ x: stored });
    }
    expect((await adjust("up", first("expense"))).json.error.message).toBe("Category does not match the type");
    expect((await adjust("down", crypto.randomUUID())).status).toBe(404);
    await expect(run("UPDATE app_transaction SET category_id = ? WHERE id = ?", first("expense"), ok.json.id)).rejects.toThrow(/group type/);
  });
});

describe("2-decimal money", () => {
  it("keeps cents through create, adjust and list without float drift, and refuses a third decimal", async () => {
    const u = await user();
    const id = await make(u.access, { name: "Cents", type: "bank_account", opening_balance: 0.1 });
    const body = { date: "2026-01-15", name: "Balance adjustment", account_id: id, direction: "up" };
    expect((await api("/adjust-create", { ...body, amount: 0.2 }, { token: u.access })).status).toBe(201);
    expect((await listed(u.access, id)).balance).toBe(0.3);
    expect((await api("/adjust-create", { ...body, amount: 0.005 }, { token: u.access })).status).toBe(422);
    expect((await api("/account-create", { name: "Bad", type: "credit_card", credit_limit: 10.123, bill_day: 0 }, { token: u.access })).status).toBe(422);
    expect((await api("/setting-update", { savings_target_amount: 1500.75 }, { token: u.access })).status).toBe(200);
    await expect(run("UPDATE app_transaction SET amount = 1.234 WHERE account_id = ?", id)).rejects.toThrow();
  });
});

describe("card opening spend and adjustment defaults", () => {
  it("takes a new card's opening figure as already spent", async () => {
    const u = await user();
    const id = await make(u.access, { name: "Card", type: "credit_card", credit_limit: 1000, bill_day: 0, opening_balance: 250.5 });
    expect((await listed(u.access, id)).balance).toBe(-250.5);
  });

  it("fills an empty name and description, and keeps what was typed", async () => {
    const u = await user();
    const account_id = await make(u.access, { name: "Bank", type: "bank_account" });
    const adjust = async (extra: object) => {
      const { json } = await api("/adjust-create", { date: "2026-01-15", account_id, amount: 5, direction: "up", ...extra }, { token: u.access });
      return row("SELECT name, description FROM app_transaction WHERE id = ?", json.id);
    };
    expect(await adjust({ name: " ", description: "" })).toEqual({ name: "Balance adjustment", description: "Manual balance adjustment" });
    expect(await adjust({ name: "Found cash", description: "In a drawer" })).toEqual({ name: "Found cash", description: "In a drawer" });
  });
});

describe("/account-delete", () => {
  const remove = (token: string, id: string) => api("/account-delete", { id }, { token });

  it("inactivates the account, keeps its transactions and frees the name", async () => {
    const u = await user();
    const id = await make(u.access, { name: "Bank", type: "bank_account", opening_balance: 10 });
    expect((await remove(u.access, id)).status).toBe(200);
    expect(await listed(u.access, id)).toBeUndefined();
    expect((await row("SELECT COUNT(*) n FROM app_transaction WHERE account_id = ? AND is_active = 1", id))!.n).toBe(1);
    expect((await remove(u.access, id)).status).toBe(404);
    expect((await api("/account-create", { name: "Bank", type: "bank_account" }, { token: u.access })).status).toBe(201);
  });

  it("is blocked by an active recurring bill, and never reaches another household", async () => {
    const u = await user();
    const other = await user();
    const id = await make(u.access, { name: "Bank", type: "bank_account" });
    expect((await remove(other.access, id)).status).toBe(404);
    const category = (await api("/category-list", {}, { token: u.access })).json.groups.find((g: any) => g.type === "expense").categories[0].id;
    await run(
      `INSERT INTO app_recurring_transaction (created_by, updated_by, household_id, recurring_day, name, category_id, account_id, start_date)
       SELECT created_by, updated_by, household_id, 1, 'Rent', ?, id, '2026-01-01' FROM app_financial_account WHERE id = ?`,
      category,
      id,
    );
    expect((await remove(u.access, id)).json.error.message).toBe("This account is used by a loan, a recurring bill or an open lend or borrow, change them first");
    expect(await listed(u.access, id)).toBeDefined();
  });
});
