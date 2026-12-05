import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { addMonths, cycleOf, dueIn, loanSchedule } from "../src/lib/dates";
import { makeHarness } from "./flow";

const { api, newHouseholdUser } = makeHarness();
const user = () => newHouseholdUser(`pln-${crypto.randomUUID().slice(0, 8)}@example.com`, `pln${crypto.randomUUID().slice(0, 6)}`);

async function household() {
  const u = await user();
  const call = (path: string, body: object = {}) => api(path, body, { token: u.access });
  const make = async (path: string, body: object) => {
    const r = await call(path, body);
    expect(r.json).toHaveProperty("id");
    return r.json.id as string;
  };
  const groups = (await call("/category-list")).json.groups as any[];
  const expense = groups.find((g) => g.type === "expense");
  const income = groups.find((g) => g.type === "income");
  const bank = await make("/account-create", { name: "Bank", type: "bank_account", opening_balance: 10_000_000 });
  const card = await make("/account-create", { name: "Card", type: "credit_card", credit_limit: 5_000_000, bill_day: 15 });
  const balance = async (id: string) => (await call("/account-list")).json.accounts.find((a: any) => a.id === id).balance as number;
  return { call, make, bank, card, balance, expense, category: expense.categories[0].id as string, salary: income.categories[0].id as string };
}

describe("cycle dates", () => {
  it("start on the picked day, or the last day of a shorter month", () => {
    expect(cycleOf("2026-11-27", 1)).toEqual({ start: "2026-11-01", end: "2026-11-30" });
    expect(cycleOf("2026-11-10", 25)).toEqual({ start: "2026-10-25", end: "2026-11-24" });
    expect(cycleOf("2027-02-28", 31)).toEqual({ start: "2027-02-28", end: "2027-03-30" });
    expect(dueIn(cycleOf("2026-11-27", 25), 5)).toBe("2026-12-05");
    expect(addMonths("2026-01-31", 1)).toBe("2026-02-28");
  });
});

describe("recurring", () => {
  it("adds a bill and an income, pays once a cycle, and keeps its kind", async () => {
    const h = await household();
    const rent = await h.make("/recurring-create", { name: "Rent", recurring_day: 5, category_id: h.category, account_id: h.bank });
    await h.make("/recurring-create", { name: "Salary", recurring_day: 25, amount: 8000, category_id: h.salary, account_id: h.bank });
    expect((await h.call("/recurring-pay", { id: rent })).json.error.fields.amount).toBe("Enter the amount");
    expect((await h.call("/recurring-pay", { id: rent, amount: 1000.5 })).status).toBe(201);
    expect((await h.call("/recurring-pay", { id: rent, amount: 1 })).json.error.message).toBe("Already paid this cycle");
    const list = (await h.call("/recurring-list")).json.recurring;
    expect(list.map((r: any) => [r.name, r.kind, r.paid])).toEqual([["Rent", "expense", true], ["Salary", "income", false]]);
    expect(await h.balance(h.bank)).toBe(9_998_999.5);
    expect((await h.call("/recurring-update", { id: rent, category_id: h.salary })).json.error.message).toBe("A bill cannot become an income, or the other way round");
    expect((await h.call("/recurring-update", { id: rent, name: "salary" })).json.error.message).toBe("Recurring name already used");
    expect((await h.call("/account-delete", { id: h.bank })).status).toBe(409);
    expect((await h.call("/recurring-delete", { id: rent })).status).toBe(200);

    // Another account for one payment: its balance moves, the bill keeps its own.
    const gym = await h.make("/recurring-create", { name: "Gym", recurring_day: 5, amount: 100, category_id: h.category, account_id: h.bank });
    const cash = await h.make("/account-create", { name: "Pocket", type: "bank_account", opening_balance: 500 });
    expect((await h.call("/recurring-pay", { id: gym, account_id: "nope" })).status).toBe(404);
    expect((await h.call("/recurring-pay", { id: gym, account_id: cash })).status).toBe(201);
    expect(await h.balance(cash)).toBe(400);
    expect(await h.balance(h.bank)).toBe(9_998_999.5);
    expect((await h.call("/recurring-list")).json.recurring.find((r: any) => r.id === gym).account_id).toBe(h.bank);
    expect((await h.call("/recurring-pay", { id: rent })).status).toBe(404);
  });
});

describe("recurring dates", () => {
  it("keeps an end date optional, lists upcoming and ended ones, and refuses to pay them", async () => {
    const h = await household();
    const base = { amount: 10, recurring_day: 5, category_id: h.category, account_id: h.bank };
    expect((await h.call("/recurring-create", { ...base, name: "Bad", start_date: "2026-05-02", end_date: "2026-05-01" })).json.error.fields.end_date).toBe(
      "End date cannot be before the start date",
    );
    const old = await h.make("/recurring-create", { ...base, name: "Old", start_date: "2020-01-01", end_date: "2020-12-31" });
    const later = await h.make("/recurring-create", { ...base, name: "Later", start_date: "2099-01-01" });
    const open = await h.make("/recurring-create", { ...base, name: "Open", start_date: "2020-01-01" });
    const states = async () => (await h.call("/recurring-list")).json.recurring.map((r: any) => [r.name, r.state, r.end_date]);
    expect(await states()).toEqual([["Open", "active", null], ["Later", "upcoming", null], ["Old", "ended", "2020-12-31"]]);
    expect((await h.call("/recurring-pay", { id: old })).json.error.message).toBe("This one has ended");
    expect((await h.call("/recurring-pay", { id: later })).json.error.message).toBe("This bill starts later");
    expect((await h.call("/recurring-update", { id: open, end_date: "2099-12-31" })).status).toBe(200);
    expect((await states())[0]).toEqual(["Open", "active", "2099-12-31"]);
    expect((await h.call("/recurring-update", { id: open, end_date: null })).status).toBe(200);
    expect((await states())[0]).toEqual(["Open", "active", null]);

    // Late only when active, unpaid, past the due day, and that day was not before the start.
    const { timezone } = (await h.call("/setting-get")).json;
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(new Date());
    const rows = (await h.call("/recurring-list")).json.recurring;
    const row = (name: string) => rows.find((r: any) => r.name === name);
    expect([row("Later").overdue, row("Old").overdue]).toEqual([false, false]);
    expect(row("Open").overdue).toBe(row("Open").due_date < today);
    await h.call("/recurring-update", { id: open, start_date: today });
    expect((await h.call("/recurring-list")).json.recurring.find((r: any) => r.id === open).overdue).toBe(false);
  });
});

describe("loan", () => {
  it("counts terms paid and refuses more than the total", async () => {
    const h = await household();
    const id = await h.make("/loan-create", {
      name: "Car", account_id: h.bank, category_id: h.category, monthly_payment_amount: 2000, total_terms: 3, terms_paid_offset: 2, payment_day: 10,
    });
    expect((await h.call("/loan-pay", { loan_id: id })).status).toBe(201);
    expect((await h.call("/loan-pay", { loan_id: id })).json.error.message).toBe("Loan is already fully paid");
    expect((await h.call("/loan-list")).json.loans[0]).toMatchObject({ terms_paid: 3, terms_left: 0, payment_day: 10 });
    expect((await h.call("/loan-update", { id, total_terms: 2, terms_paid_offset: 2 })).json.error.message).toBe("Fewer terms than already paid");
    expect((await h.call("/loan-create", { name: "X", account_id: h.bank, category_id: h.salary, monthly_payment_amount: 1, total_terms: 1, payment_day: 10 })).json.error.message).toBe("Choose an expense category");
    expect((await h.call("/loan-delete", { id })).status).toBe(200);
  });
});

describe("loan first payment date", () => {
  it("is worked out from the payment day, today and the terms already paid", async () => {
    const h = await household();
    const { timezone } = (await h.call("/setting-get")).json;
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(new Date());
    const base = { account_id: h.bank, category_id: h.category, monthly_payment_amount: 10, total_terms: 36 };
    const one = async () => (await h.call("/loan-list")).json.loans[0];
    expect((await h.call("/loan-create", { ...base, name: "Bad" })).json.error.fields.payment_day).toBe("Day must be 1 to 31");
    const id = await h.make("/loan-create", { ...base, name: "Car", payment_day: 31, terms_paid_offset: 12 });
    const first = await one();
    // Twelve months on from the first payment is the next payment day, not before today.
    const next = addMonths(first.start_date, 12, 31);
    expect(next >= today && addMonths(next, -1, 31) < today).toBe(true);
    expect(first).toMatchObject({ payment_day: 31, finish_date: addMonths(first.start_date, 36, 31) });
    // A change of name leaves the dates alone; one more term already paid starts a month earlier.
    await h.call("/loan-update", { id, name: "Van" });
    expect((await one()).start_date).toBe(first.start_date);
    await h.call("/loan-update", { id, terms_paid_offset: 13 });
    expect(await one()).toMatchObject({ start_date: addMonths(first.start_date, -1, 31), payment_day: 31 });
  });
});

describe("loan next payment date", () => {
  it("takes any month's payment date, and no other day", async () => {
    const h = await household();
    const { timezone } = (await h.call("/setting-get")).json;
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(new Date());
    const base = { account_id: h.bank, category_id: h.category, monthly_payment_amount: 10, total_terms: 36, terms_paid_offset: 12, payment_day: 15 };
    const bad = await h.call("/loan-create", { ...base, name: "Bad", next_due: addMonths(today, 0, 16) });
    expect(bad.json.error.fields.next_due).toBe("Must be a payment date on the monthly due day");
    for (const months of [-3, 0, 1]) {
      const chosen = addMonths(today, months, 15);
      const id = await h.make("/loan-create", { ...base, name: `Loan ${months}`, next_due: chosen });
      const loan = (await h.call("/loan-list")).json.loans.find((l: { id: string }) => l.id === id);
      expect(loan).toMatchObject({ start_date: addMonths(chosen, -12, 15), due_date: chosen, terms_missed: months < 0 ? expect.any(Number) : chosen < today ? 1 : 0 });
    }
  });
});

describe("loan edit of the next payment date", () => {
  it("counts the payments made here, and leaves the dates alone when it is not said", async () => {
    const h = await household();
    const { timezone } = (await h.call("/setting-get")).json;
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(new Date());
    const id = await h.make("/loan-create", { name: "Car", account_id: h.bank, category_id: h.category, monthly_payment_amount: 10, total_terms: 36, payment_day: 15, terms_paid_offset: 2 });
    await h.make("/loan-pay", { loan_id: id });
    const one = async () => (await h.call("/loan-list")).json.loans[0];
    const before = (await one()).start_date;
    await h.call("/loan-update", { id, name: "Van" });
    expect((await one()).start_date).toBe(before);
    const next = addMonths(today, 1, 15);
    expect((await h.call("/loan-update", { id, next_due: next })).status).toBe(200);
    expect(await one()).toMatchObject({ start_date: addMonths(next, -3, 15), due_date: next });
  });
});

describe("loan payment account", () => {
  it("is the loan's own unless another is chosen for that payment", async () => {
    const h = await household();
    const other = await h.make("/account-create", { name: "Other", type: "bank_account", opening_balance: 100 });
    const id = await h.make("/loan-create", { name: "Car", account_id: h.bank, category_id: h.category, monthly_payment_amount: 10, total_terms: 36, payment_day: 15 });
    const paid = await h.make("/loan-pay", { loan_id: id, account_id: other });
    const row = await env.DB.prepare("SELECT account_id FROM app_transaction WHERE id = ?").bind(paid).first();
    expect(row).toEqual({ account_id: other });
    expect((await h.call("/loan-list")).json.loans[0].account_id).toBe(h.bank);
  });
});

describe("loan schedule", () => {
  const base = { start: "2026-01-09", day: 9, paid: 10, total: 36, today: "2026-11-20" };

  it("counts the unpaid terms whose day has gone by, from the oldest", () => {
    expect(loanSchedule(base)).toEqual({ due_date: "2026-11-09", terms_missed: 1 });
    expect(loanSchedule({ ...base, paid: 8 })).toEqual({ due_date: "2026-09-09", terms_missed: 3 });
    expect(loanSchedule({ ...base, paid: 11 })).toEqual({ due_date: "2026-12-09", terms_missed: 0 });
    // The due day itself is not missed yet, and a finished loan misses nothing.
    expect(loanSchedule({ ...base, today: "2026-11-09" }).terms_missed).toBe(0);
    expect(loanSchedule({ ...base, paid: 36, total: 36, today: "2030-01-01" }).terms_missed).toBe(0);
  });

  it("comes with the list, with the amount paid", async () => {
    const h = await household();
    const id = await h.make("/loan-create", { name: "Car", account_id: h.bank, category_id: h.category, monthly_payment_amount: 10, total_terms: 36, payment_day: 9, terms_paid_offset: 12 });
    const one = async () => (await h.call("/loan-list")).json.loans[0];
    expect(await one()).toMatchObject({ terms_missed: 0, paid: false, paid_amount: 120 });
    await h.call("/loan-pay", { loan_id: id, amount: 12.5 });
    expect(await one()).toMatchObject({ terms_missed: 0, paid: true, paid_amount: 132.5 });
  });
});

describe("credit card bills", () => {
  it("are paid in parts, never past the remaining", async () => {
    const h = await household();
    const bill = { account_id: h.card, date: "2026-11-15", amount: 1000, minimum_payment: 100 };
    const id = await h.make("/cc-bill-create", bill);
    expect((await h.call("/cc-bill-create", bill)).json.error.message).toBe("A bill for this date already exists");
    expect((await h.call("/cc-bill-create", { ...bill, account_id: h.bank })).json.error.message).toBe("Bills only exist for credit cards");
    const pay = (amount: number, from = h.bank) => h.call("/cc-bill-pay", { bill_id: id, from_account_id: from, amount });
    expect((await pay(400)).status).toBe(201);
    expect((await pay(700)).json.error.message).toBe("More than the remaining amount");
    // Changing a payment keeps to the same limit.
    const part = (await env.DB.prepare("SELECT id FROM app_transaction WHERE ref_id = ? AND transaction_type = 'transfer_out'").bind(id).first<{ id: string }>())!.id;
    expect((await h.call("/transaction-update", { id: part, amount: 1001 })).json.error.message).toBe("More than the remaining amount");
    expect((await h.call("/transaction-update", { id: part, amount: 400 })).status).toBe(200);
    expect((await pay(1, h.card)).json.error.message).toBe("Choose two different accounts");
    expect((await pay(600)).status).toBe(201);
    expect((await h.call("/cc-bill-list")).json.bills[0]).toMatchObject({ paid: 1000, remaining: 0, settled: true });
    expect(await h.balance(h.bank)).toBe(9_999_000);
    expect(await h.balance(h.card)).toBe(1000);
    expect((await h.call("/cc-bill-update", { id, account_id: h.bank })).json.error.message).toBe("The card of a bill cannot change");
    expect((await h.call("/cc-bill-delete", { id })).status).toBe(200);
  });
});

describe("budget", () => {
  it("sums what was spent and allows one monthly budget per target", async () => {
    const h = await household();
    const monthly = { category_id: h.category, period_type: "monthly_cycle", start_date: "2026-11-01", amount: 5000 };
    const id = await h.make("/budget-create", monthly);
    await h.make("/budget-create", { group_id: h.expense.id, period_type: "date_range", start_date: "2020-01-01", end_date: "2040-01-01", amount: 9000, paid_offset: 100 });
    expect((await h.call("/budget-create", monthly)).json.error.message).toBe("A monthly budget already exists for these months, edit it");
    expect((await h.call("/budget-create", { ...monthly, category_id: h.salary })).json.error.message).toBe("Budgets are for expenses only");
    expect((await h.call("/budget-create", { ...monthly, end_date: "2026-10-01" })).status).toBe(422);
    const rent = await h.make("/recurring-create", { name: "Rent", recurring_day: 5, amount: 250, category_id: h.category, account_id: h.bank });
    expect((await h.call("/recurring-pay", { id: rent })).status).toBe(201);
    const budgets = (await h.call("/budget-list")).json.budgets;
    expect(budgets.map((b: any) => [b.period_type, b.spent, b.remaining])).toEqual([["monthly_cycle", 250, 4750], ["date_range", 350, 8650]]);
    expect((await h.call("/budget-update", { id, period_type: "date_range" })).json.error.message).toBe("The target of a budget cannot change");
    expect((await h.call("/budget-update", { id, amount: 6000 })).status).toBe(200);
    expect((await h.call("/budget-delete", { id })).status).toBe(200);
  });
});

describe("monthly budget dates", () => {
  it("repeats until its end date, and lets another follow it", async () => {
    const h = await household();
    const monthly = { category_id: h.category, period_type: "monthly_cycle", start_date: "2020-01-01", amount: 5000 };
    const first = await h.make("/budget-create", monthly);
    expect((await h.call("/budget-create", { ...monthly, start_date: "2040-01-01" })).status).toBe(409);
    expect((await h.call("/budget-update", { id: first, end_date: "2020-06-30" })).status).toBe(200);
    const next = await h.make("/budget-create", { ...monthly, start_date: "2040-01-01" });
    const list = async () => (await h.call("/budget-list")).json.budgets.map((b: any) => [b.id, b.state, b.end_date]);
    expect(await list()).toEqual([[first, "ended", "2020-06-30"], [next, "upcoming", null]]);
    // What has ended stays as it was, also once nothing follows it.
    expect((await h.call("/budget-delete", { id: next })).status).toBe(200);
    expect((await h.call("/budget-update", { id: first, end_date: null })).json.error.code).toBe("budget_ended");
    expect(await list()).toEqual([[first, "ended", "2020-06-30"]]);
  });
});

describe("budget cycles", () => {
  it("adjusts the current cycle only, and keeps past cycles when the amount changes", async () => {
    const h = await household();
    const month = (offset: number) => `${addMonths(new Date().toISOString().slice(0, 8) + "01", offset)}`;
    const id = await h.make("/budget-create", { category_id: h.category, period_type: "monthly_cycle", start_date: month(-2), amount: 5000 });
    const history = async () => (await h.call("/budget-history", { id })).json.months.map((m: any) => [m.current, m.amount, m.adjusted]);
    const listed = async () => (await h.call("/budget-list")).json.budgets.map((b: any) => [b.amount, b.cycle_amount, b.adjusted, b.remaining]);

    expect((await h.call("/budget-adjust", { id, amount: 0 })).status).toBe(422);
    expect((await h.call("/budget-adjust", { id, amount: 7000 })).status).toBe(200);
    expect((await h.call("/budget-adjust", { id, amount: 7500 })).status).toBe(200);
    expect(await listed()).toEqual([[5000, 7500, true, 7500]]);

    expect((await h.call("/budget-update", { id, amount: 6000 })).status).toBe(200);
    expect(await history()).toEqual([[true, 7500, true], [false, 5000, false], [false, 5000, false]]);
    expect((await h.call("/budget-adjust", { id, amount: null })).status).toBe(200);
    expect(await history()).toEqual([[true, 6000, false], [false, 5000, false], [false, 5000, false]]);
  });

  it("splits a date range by cycle and cannot adjust it, nor a budget not running", async () => {
    const h = await household();
    const range = await h.make("/budget-create", { category_id: h.category, period_type: "date_range", start_date: "2020-01-15", end_date: "2020-03-10", amount: 900 });
    const months = (await h.call("/budget-history", { id: range })).json.months;
    expect(months.map((m: any) => [m.start, m.end])).toEqual([["2020-03-01", "2020-03-10"], ["2020-02-01", "2020-02-29"], ["2020-01-15", "2020-01-31"]]);
    expect((await h.call("/budget-adjust", { id: range, amount: 1 })).json.error.message).toBe("Only a monthly budget can be adjusted");
    const later = await h.make("/budget-create", { category_id: h.category, period_type: "monthly_cycle", start_date: "2040-01-01", amount: 5 });
    expect((await h.call("/budget-history", { id: later })).json.months).toEqual([]);
    expect((await h.call("/budget-adjust", { id: later, amount: 1 })).json.error.message).toBe("This budget does not cover the current cycle");
  });
});

describe("lend and borrow", () => {
  const list = async (h: Awaited<ReturnType<typeof household>>) => (await h.call("/lend-borrow-list")).json.records as any[];

  it("moves money out and back, in parts, never past the amount", async () => {
    const h = await household();
    const base = { direction: "lend", name: "Car repair", person_name: "Bob", amount: 1000, account_id: h.bank };
    expect((await h.call("/lend-borrow-create", { ...base, person_name: " " })).json.error.fields.person_name).toBeTruthy();
    expect((await h.call("/lend-borrow-create", { ...base, date: "2026-05-02", due_date: "2026-05-01" })).json.error.fields.due_date).toBeTruthy();
    expect((await h.call("/lend-borrow-create", { ...base, paid_offset: 100 })).json.error.fields.paid_offset).toBeTruthy();
    const id = await h.make("/lend-borrow-create", base);
    expect((await h.call("/lend-borrow-update", { id, paid_offset: 100 })).json.error.fields.paid_offset).toBeTruthy();
    expect(await h.balance(h.bank)).toBe(9_999_000);
    expect((await h.call("/lend-borrow-pay", { id, amount: 400 })).status).toBe(201);
    expect((await h.call("/lend-borrow-pay", { id, amount: 700 })).json.error.code).toBe("over_remaining");
    expect(await h.balance(h.bank)).toBe(9_999_400);
    const row = async (type: string) => (await env.DB.prepare("SELECT id FROM app_transaction WHERE ref_id = ? AND transaction_type = ?").bind(id, type).first<{ id: string }>())!.id;
    expect((await h.call("/transaction-update", { id: await row("debt_out"), amount: 900 })).json.error.code).toBe("lend_borrow_first");
    expect((await h.call("/transaction-update", { id: await row("debt_in"), amount: 1001 })).json.error.code).toBe("over_remaining");
    expect((await h.call("/transaction-delete", { id: await row("debt_out") })).json.error.code).toBe("lend_borrow_first");
    expect((await h.call("/account-delete", { id: h.bank })).status).toBe(409);
    expect((await h.call("/lend-borrow-delete", { id })).json.error.code).toBe("has_repayments");
    expect((await h.call("/lend-borrow-update", { id, amount: 300 })).json.error.code).toBe("below_repaid");
    expect((await h.call("/lend-borrow-update", { id, amount: 2000, name: "Repair", account_id: h.card })).status).toBe(200);
    expect(await h.balance(h.bank)).toBe(10_000_400);
    expect(await h.balance(h.card)).toBe(-2000);
    expect((await list(h))[0]).toMatchObject({ name: "Repair", amount: 2000, paid: 400, remaining: 1600, state: "open", recorded: true });
    const names = await env.DB.prepare("SELECT name, description, exclude_from_pnl, category_id FROM app_transaction WHERE ref_id = ? ORDER BY transaction_type").bind(id).all();
    expect(names.results).toEqual([
      { name: "Repair", description: "Repayment from Bob", exclude_from_pnl: 1, category_id: null },
      { name: "Repair", description: "Lent to Bob", exclude_from_pnl: 1, category_id: null },
    ]);
    expect((await h.call("/lend-borrow-pay", { id, amount: 1600 })).status).toBe(201);
    expect((await list(h))[0]).toMatchObject({ remaining: 0, state: "settled" });
    expect((await h.call("/lend-borrow-write-off", { id })).json.error.code).toBe("settled");
  });

  it("leaves the money out of profit and loss unless told to count it", async () => {
    const h = await household();
    const base = { direction: "lend", name: "Car repair", person_name: "Bob", amount: 1000, account_id: h.bank };
    const excluded = async (id: string) =>
      (await env.DB.prepare("SELECT transaction_type t, exclude_from_pnl x FROM app_transaction WHERE ref_id = ? ORDER BY transaction_type").bind(id).all()).results;
    expect((await h.call("/lend-borrow-create", { ...base, exclude_from_pnl: "no" })).json.error.fields.exclude_from_pnl).toBeTruthy();
    const id = await h.make("/lend-borrow-create", { ...base, exclude_from_pnl: false });
    expect((await list(h))[0]).toMatchObject({ exclude_from_pnl: false });
    expect((await h.call("/lend-borrow-pay", { id, amount: 100, exclude_from_pnl: false })).status).toBe(201);
    expect(await excluded(id)).toEqual([{ t: "debt_in", x: 0 }, { t: "debt_out", x: 0 }]);
    // Left out of an update, the choice stays; sent, it changes the first transaction only.
    expect((await h.call("/lend-borrow-update", { id, name: "Repair" })).status).toBe(200);
    expect(await excluded(id)).toEqual([{ t: "debt_in", x: 0 }, { t: "debt_out", x: 0 }]);
    expect((await h.call("/lend-borrow-update", { id, exclude_from_pnl: true })).status).toBe(200);
    expect(await excluded(id)).toEqual([{ t: "debt_in", x: 0 }, { t: "debt_out", x: 1 }]);
  });

  it("can leave the balance alone, be written off and reopened, and be deleted while nothing is paid back", async () => {
    const h = await household();
    const base = { name: "Loan", person_name: "Alice", amount: 500, account_id: h.bank };
    const old = await h.make("/lend-borrow-create", { ...base, direction: "borrow", record_transaction: false, paid_offset: 100 });
    expect(await h.balance(h.bank)).toBe(10_000_000);
    expect((await list(h))[0]).toMatchObject({ remaining: 400, recorded: false });
    expect((await h.call("/lend-borrow-write-off", { id: old })).status).toBe(200);
    expect((await list(h))[0]).toMatchObject({ state: "written_off", remaining: 400 });
    for (const path of ["/lend-borrow-pay", "/lend-borrow-update", "/lend-borrow-delete"]) {
      expect((await h.call(path, { id: old, amount: 1 })).json.error.code).toBe("written_off");
    }
    expect((await h.call("/lend-borrow-reopen", { id: old })).status).toBe(200);
    expect((await h.call("/lend-borrow-pay", { id: old, amount: 400 })).status).toBe(201);
    expect(await h.balance(h.bank)).toBe(9_999_600);

    const typo = await h.make("/lend-borrow-create", { ...base, direction: "borrow" });
    expect(await h.balance(h.bank)).toBe(10_000_100);
    expect((await h.call("/lend-borrow-delete", { id: typo })).status).toBe(200);
    expect(await h.balance(h.bank)).toBe(9_999_600);
    expect(await list(h)).toHaveLength(1);
    // Nothing open uses the account any more.
    expect((await h.call("/account-delete", { id: h.bank })).status).toBe(200);
  });
});

describe("a list asked about a past cycle", () => {
  it("shows what was unpaid then, and refuses a date that is not one", async () => {
    const h = await household();
    await h.make("/recurring-create", { name: "Internet", amount: 300_000, recurring_day: 5, category_id: h.category, account_id: h.bank, start_date: "2026-01-01" });
    const past = (await h.call("/recurring-list", { date: "2026-02-10" })).json.recurring[0];
    expect(past).toMatchObject({ due_date: "2026-02-05", paid: false, state: "active" });
    expect((await h.call("/recurring-list", { date: "soon" })).status).toBe(422);
    await h.make("/loan-create", { name: "Car", monthly_payment_amount: 1000, total_terms: 24, payment_day: 7, category_id: h.category, account_id: h.bank });
    expect((await h.call("/loan-list", { date: "2026-02-10" })).json.loans[0]).toMatchObject({ cycle_due: "2026-02-07", paid: false });
  });
});

describe("finished records", () => {
  it("cannot be changed: an ended recurring, a paid loan and a paid card bill; the bill list names who paid", async () => {
    const h = await household();
    const old = await h.make("/recurring-create", { name: "Old", category_id: h.category, account_id: h.bank, recurring_day: 5, amount: 10, start_date: "2020-01-01", end_date: "2020-03-31" });
    expect((await h.call("/recurring-update", { id: old, end_date: null })).json.error.code).toBe("recurring_ended");
    const loan = await h.make("/loan-create", { name: "Done", account_id: h.bank, category_id: h.category, monthly_payment_amount: 10, total_terms: 1, payment_day: 10 });
    expect((await h.call("/loan-pay", { loan_id: loan })).status).toBe(201);
    expect((await h.call("/loan-update", { id: loan, name: "Again" })).json.error.code).toBe("loan_paid");
    const card = await h.make("/account-create", { name: "Visa", type: "credit_card", credit_limit: 5000, bill_day: 0 });
    const bill = await h.make("/cc-bill-create", { account_id: card, date: "2026-01-20", amount: 100 });
    expect((await h.call("/cc-bill-list")).json.bills[0].last_paid_from).toBeNull();
    expect((await h.call("/cc-bill-pay", { bill_id: bill, amount: 100, from_account_id: h.bank })).status).toBe(201);
    expect((await h.call("/cc-bill-list")).json.bills[0].last_paid_from).toBe(h.bank);
    expect((await h.call("/cc-bill-update", { id: bill, amount: 200 })).json.error.code).toBe("bill_paid");
    const lent = await h.make("/lend-borrow-create", { direction: "lend", name: "Loan", person_name: "Bob", amount: 50, date: "2026-01-05", account_id: h.bank });
    expect((await h.call("/lend-borrow-pay", { id: lent, amount: 50 })).status).toBe(201);
    expect((await h.call("/lend-borrow-update", { id: lent, name: "Again" })).json.error.code).toBe("settled");
    const { groups } = (await h.call("/category-list")).json;
    const used = groups.flatMap((g: any) => g.categories).find((c: any) => c.id === h.category);
    expect(used.used).toBe(true);
    expect(groups.every((g: any) => g.has_budget === false)).toBe(true);
  });
});
