import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { depsFor, type SolmsTurn } from "../src/lib/deps";
import { makeHarness } from "./flow";
import { row, rows, run } from "./helpers";

describe("/solms-chat", () => {
  it("sends the logged-in person's turn to the agent and returns the reply", async () => {
    const { deps, api, newHouseholdUser } = makeHarness();
    const seen: SolmsTurn[] = [];
    deps.askSolms = async (turn) => {
      seen.push(turn);
      return { reply: "Hello", proposals: [] };
    };
    const u = await newHouseholdUser("alice@example.com", "alice");
    const res = await api("/solms-chat", { message: "  hi  ", householdId: "someone-else" }, { token: u.access });
    expect([res.status, res.json]).toEqual([200, { reply: "Hello", proposals: [] }]);
    expect(seen).toEqual([{ householdId: u.household, userId: u.id, userName: "alice test", timezone: "Asia/Jakarta", message: "hi" }]);
  });

  it("asks the agent for a greeting for the logged-in person", async () => {
    const { deps, api, newHouseholdUser } = makeHarness();
    const seen: SolmsTurn[] = [];
    deps.askSolms = async (turn) => {
      seen.push(turn);
      return { reply: "Hello", proposals: [] };
    };
    const u = await newHouseholdUser("carol@example.com", "carol");
    expect((await api("/solms-greet", {})).status).toBe(401);
    expect((await api("/solms-greet", {}, { token: u.access })).json).toEqual({ reply: "Hello", proposals: [] });
    expect(seen).toEqual([{ householdId: u.household, userId: u.id, userName: "alice test", timezone: "Asia/Jakarta", message: "", greet: true }]);
  });

  it("needs a login and a message", async () => {
    const { api, newHouseholdUser } = makeHarness();
    expect((await api("/solms-chat", { message: "hi" })).status).toBe(401);
    const u = await newHouseholdUser("bob@example.com", "bobby");
    expect((await api("/solms-chat", { message: " " }, { token: u.access })).status).toBe(422);
    expect((await api("/solms-chat", { message: "x".repeat(2001) }, { token: u.access })).status).toBe(422);
  });

  it("answers 502 when the agent fails", async () => {
    expect(await depsFor(env).askSolms({ householdId: "h", userId: "u", userName: "a", timezone: "UTC", message: "hi" })).toEqual({ reply: "stand-in", proposals: [] });
    const down = depsFor({ ...env, AGENT: { fetch: async () => new Response("{}", { status: 502 }) } } as any);
    await expect(down.askSolms({ householdId: "h", userId: "u", userName: "a", timezone: "UTC", message: "hi" })).rejects.toMatchObject({ status: 502, code: "solms_unavailable" });
  });
});

describe("/solms-history", () => {
  it("pages back through the person's own last 50 messages, without tool rows", async () => {
    const { api, newHouseholdUser } = makeHarness();
    const u = await newHouseholdUser("hist@example.com", "history");
    const other = await newHouseholdUser("hist2@example.com", "history2");
    const add = (who: typeof u, role: string, content: string, toolCalls: string | null = null, callId: string | null = null) =>
      run(
        "INSERT INTO agent_short_term_memory (household_id, user_id, session_id, part_id, role, content, tool_calls, tool_call_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        who.household, who.id, crypto.randomUUID(), crypto.randomUUID(), role, content, toolCalls, callId,
      );
    for (let i = 1; i <= 60; i++) await add(u, i % 2 ? "user" : "assistant", `m${i}`);
    await add(u, "assistant", "looking", "[]");
    await add(u, "tool", "result", null, "c1");
    await add(u, "summary", "short");
    await add(other, "user", "not yours");

    const page = async (before?: number) => (await api("/solms-history", before ? { before } : {}, { token: u.access })).json;
    const first = await page();
    expect([first.messages.length, first.messages[0].text, first.messages.at(-1).text, first.messages.at(-1).from, first.more]).toEqual([20, "m41", "m60", "solms", true]);
    const second = await page(first.messages[0].id);
    const third = await page(second.messages[0].id);
    expect([third.messages.length, third.messages[0].text, third.more]).toEqual([10, "m11", false]);
    expect((await api("/solms-history", {})).status).toBe(401);
  });
});

describe("/solms-image", () => {
  it("keeps a JPEG for its sender only, and its id goes with the chat", async () => {
    const { deps, app, api, newHouseholdUser } = makeHarness();
    const seen: SolmsTurn[] = [];
    deps.askSolms = async (turn) => {
      seen.push(turn);
      return { reply: "Read", proposals: [] };
    };
    const a = await newHouseholdUser("img@example.com", "imga");
    const b = await newHouseholdUser("img2@example.com", "imgb");
    const upload = (token: string, bytes: number[]) =>
      app.request("/solms-image", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "image/jpeg" }, body: new Uint8Array(bytes) }, env);
    expect((await upload(a.access, [1, 2, 3])).status).toBe(422);
    const res = await upload(a.access, [0xff, 0xd8, 0xff, 0xe0]);
    expect(res.status).toBe(201);
    const { image_id } = (await res.json()) as { image_id: string };
    expect((await api("/solms-chat", { message: "", image_id }, { token: b.access })).status).toBe(404);
    expect((await api("/solms-chat", { image_id }, { token: a.access })).status).toBe(200);
    expect(seen.at(-1)).toMatchObject({ message: "", imageId: image_id });

    const photo = (token: string) => api("/solms-photo", { image_id }, { token });
    expect((await photo(a.access)).json).toEqual({ photo: "data:image/jpeg;base64,/9j/4A==" });
    expect((await photo(b.access)).status).toBe(404);
    expect((await api("/solms-photo", { image_id: "../x" }, { token: a.access })).status).toBe(404);
    await run(
      "INSERT INTO agent_short_term_memory (household_id, user_id, session_id, part_id, role, content, image_id) VALUES (?, ?, ?, ?, 'user', '[photo]', ?)",
      a.household, a.id, crypto.randomUUID(), crypto.randomUUID(), image_id,
    );
    expect((await api("/solms-history", {}, { token: a.access })).json.messages[0]).toMatchObject({ text: "[photo]", image_id });
  });
});

describe("/solms-confirm", () => {
  async function setup(email: string, username: string) {
    const { api, newHouseholdUser } = makeHarness();
    const u = await newHouseholdUser(email, username);
    for (const name of ["Bank", "Cash"]) await api("/account-create", { name, type: "bank_account", icon: "cash" }, { token: u.access });
    const accounts = await rows("SELECT id FROM app_financial_account WHERE household_id = ? ORDER BY name", u.household);
    const category = await row(
      "SELECT k.id FROM app_transaction_category k JOIN app_transaction_group g ON g.id = k.group_id WHERE k.household_id = ? AND g.type = 'expense'",
      u.household,
    );
    const propose = async (kind: string, payload: object) => {
      const id = crypto.randomUUID();
      await run(
        "INSERT INTO agent_proposal (id, household_id, user_id, message_id, kind, payload, card) VALUES (?, ?, ?, 1, ?, ?, ?)",
        id, u.household, u.id, kind, JSON.stringify(payload), "{}",
      );
      return id;
    };
    const confirm = (id: string, token = u.access) => api("/solms-confirm", { id }, { token });
    return { u, api, newHouseholdUser, accounts, category, propose, confirm };
  }
  it("says what is left of the limit on a credit card, then his wish, also in the chat", async () => {
    const t = await setup("left@example.com", "lefter");
    await t.api("/account-create", { name: "Visa", type: "credit_card", icon: "card", credit_limit: 1000000, bill_day: 5 }, { token: t.u.access });
    const card = await row("SELECT id FROM app_financial_account WHERE household_id = ? AND name = 'Visa'", t.u.household);
    await run("INSERT INTO agent_short_term_memory (household_id, user_id, session_id, part_id, role, content) VALUES (?, ?, ?, ?, 'user', 'kopi')", t.u.household, t.u.id, crypto.randomUUID(), crypto.randomUUID());
    const id = await t.propose("transaction", { type: "expense", date: "2026-01-05", name: "Coffee", amount: 25000, category_id: t.category.id, account_id: card.id, done_message: "Selamat ulang tahun!" });
    const line = "Kartu Kredit Visa sisa **Rp.\u00a0975.000**. Selamat ulang tahun!";
    expect((await t.confirm(id)).json.reply).toBe(line);
    expect((await row("SELECT content FROM agent_short_term_memory WHERE user_id = ? ORDER BY id DESC", t.u.id)).content).toBe(line);
  });

  const made = (hid: string) => rows("SELECT name, created_via_solms FROM app_transaction WHERE household_id = ? ORDER BY name, transaction_type", hid);

  it("changes saved records only on Confirm, all or nothing", async () => {
    const t = await setup("edit@example.com", "editor");
    const [bank, cash] = t.accounts;
    const as = { token: t.u.access };
    await t.api("/transfer-create", { date: "2026-01-05", name: "Top up", amount: 5000, from_account_id: bank.id, to_account_id: cash.id }, as);
    const out = await row("SELECT id FROM app_transaction WHERE household_id = ? AND transaction_type = 'transfer_out'", t.u.household);
    const legs = () => rows("SELECT account_id, amount FROM app_transaction WHERE household_id = ? AND is_active = 1 ORDER BY transaction_type DESC", t.u.household);
    // Both ends swapped at once.
    const swap = await t.propose("edit", { account_id: cash.id, updates: [{ id: out.id, amount: 7000, account_id: cash.id, other_account_id: bank.id }] });
    expect((await t.confirm(swap)).status).toBe(201);
    expect(await legs()).toEqual([{ account_id: cash.id, amount: 7000 }, { account_id: bank.id, amount: 7000 }]);
    expect((await t.confirm(swap)).status).toBe(409);

    const bought = await t.propose("receipt", { date: "2026-01-06", account_id: bank.id, vendor_name: "Fresh Mart", items: [{ name: "Milk", amount: 1000, category_id: t.category.id }, { name: "Eggs", amount: 2000, category_id: t.category.id }] });
    expect((await t.confirm(bought)).status).toBe(201);
    const items = await rows("SELECT id, name, receipt_id FROM app_transaction WHERE household_id = ? AND receipt_id <> '-' ORDER BY name", t.u.household);
    const now = () => rows("SELECT name, amount FROM app_transaction WHERE household_id = ? AND receipt_id <> '-' AND is_active = 1 ORDER BY name", t.u.household);
    const add = { name: "Rice", amount: 3000, category_id: t.category.id, account_id: bank.id, date: "2026-01-06", vendor_name: "Fresh Mart", receipt_id: items[0].receipt_id };
    // One wrong part and nothing changes.
    const wrong = await t.propose("edit", { account_id: bank.id, removes: [items[0].id], adds: [{ ...add, amount: -1 }] });
    expect((await t.confirm(wrong)).status).toBe(422);
    expect(await now()).toHaveLength(2);
    const good = await t.propose("edit", { account_id: bank.id, updates: [{ id: items[1].id, amount: 1500 }], removes: [items[0].id], adds: [add] });
    expect((await t.confirm(good)).status).toBe(201);
    expect(await now()).toEqual([{ name: "Milk", amount: 1500 }, { name: "Rice", amount: 3000 }]);

    // Another household's record is not found.
    const o = await setup("edit2@example.com", "editor2");
    const theirs = await o.propose("edit", { account_id: o.accounts[0].id, updates: [{ id: out.id, amount: 1 }] });
    expect((await o.confirm(theirs)).status).toBe(404);
  });

  it("saves the money once, only for the person it was proposed to", async () => {
    const t = await setup("confirm@example.com", "confirmer");
    const id = await t.propose("transaction", { type: "expense", date: "2026-01-05", name: "Coffee", amount: 25000, category_id: t.category.id, account_id: t.accounts[0].id });
    const other = await t.newHouseholdUser("confirm2@example.com", "confirmer2");
    expect((await t.confirm(id, other.access)).status).toBe(404);
    expect(await made(t.u.household)).toEqual([]);
    await run(
      "INSERT INTO agent_short_term_memory (household_id, user_id, session_id, part_id, role, content) VALUES (?, ?, ?, ?, 'assistant', 'Check it')",
      t.u.household, t.u.id, crypto.randomUUID(), crypto.randomUUID(),
    );
    const first = await t.confirm(id);
    expect(first.status).toBe(201);
    expect(first.json.reply).toBe("Bank Bank sisa **-\u2060Rp.\u00a025.000**.");
    expect((await t.confirm(id)).status).toBe(409);
    expect(await rows("SELECT content FROM agent_short_term_memory WHERE user_id = ? ORDER BY id", t.u.id)).toEqual([{ content: "Check it" }, { content: first.json.reply }]);
    expect(await made(t.u.household)).toEqual([{ name: "Coffee", created_via_solms: 1 }]);
    expect(await row("SELECT status FROM agent_proposal WHERE id = ?", id)).toEqual({ status: "confirmed" });
  });

  it("saves a transfer and a receipt, and nothing when a check fails", async () => {
    const t = await setup("confirm3@example.com", "confirmer3");
    const [from, to] = t.accounts;
    const move = await t.propose("transfer", { date: "2026-01-05", name: "Top up", amount: 1000, from_account_id: from.id, to_account_id: to.id });
    const item = { name: "Milk", amount: 20000, category_id: t.category.id };
    const receipt = await t.propose("receipt", { account_id: from.id, date: "2026-01-05", vendor_name: "Shop", items: [item] });
    const bad = await t.propose("receipt", { account_id: from.id, date: "2026-01-05", items: [item, { ...item, category_id: "nope" }] });
    expect((await t.confirm(move)).status).toBe(201);
    expect((await t.confirm(receipt)).status).toBe(201);
    expect((await t.confirm(bad)).status).toBe(404);
    expect((await made(t.u.household)).map((r) => r.name)).toEqual(["Milk", "Top up", "Top up"]);
    expect(await row("SELECT status FROM agent_proposal WHERE id = ?", bad)).toEqual({ status: "pending" });
  });

  it("refuses a closed one, and the database refuses to decide twice", async () => {
    const t = await setup("confirm4@example.com", "confirmer4");
    const id = await t.propose("transaction", {});
    await expect(run("UPDATE agent_proposal SET status = 'cancelled' WHERE id = ?", id)).rejects.toThrow();
    await run("UPDATE agent_proposal SET status = 'cancelled', decided_at = unixepoch() WHERE id = ?", id);
    await expect(run("UPDATE agent_proposal SET status = 'confirmed' WHERE id = ?", id)).rejects.toThrow("already decided");
    expect((await t.confirm(id)).status).toBe(409);
  });

  it("pays a recurring item, a loan term and a card bill, and keeps the card waiting when refused", async () => {
    const t = await setup("pay@example.com", "payer");
    const [bank] = t.accounts;
    const make = async (path: string, body: object) => (await t.api(path, body, { token: t.u.access })).json.id as string;
    const card = await make("/account-create", { name: "Visa", type: "credit_card", credit_limit: 5000000, bill_day: 15 });
    const rent = await make("/recurring-create", { name: "Rent", start_date: "2026-01-01", recurring_day: 5, amount: 1000, category_id: t.category.id, account_id: bank.id });
    const car = await make("/loan-create", { name: "Car", monthly_payment_amount: 2000, total_terms: 12, payment_day: 7, category_id: t.category.id, account_id: bank.id });
    const bill = await make("/cc-bill-create", { account_id: card, date: "2026-01-02", amount: 3000, minimum_payment: 300 });
    const recurring = await t.propose("recurring", { id: rent, amount: 1000, date: "2026-01-05", account_id: bank.id });
    const again = await t.propose("recurring", { id: rent, amount: 1000, date: "2026-01-06", account_id: bank.id });
    expect((await t.confirm(recurring)).status).toBe(201);
    expect((await t.confirm(again)).json.error.code).toBe("recurring_paid");
    expect(await row("SELECT status FROM agent_proposal WHERE id = ?", again)).toEqual({ status: "pending" });
    expect((await t.confirm(await t.propose("loan", { loan_id: car, amount: 2000, date: "2026-01-07", account_id: bank.id }))).status).toBe(201);
    expect((await t.confirm(await t.propose("cc_bill", { bill_id: bill, amount: 3000, date: "2026-01-08", from_account_id: bank.id }))).status).toBe(201);
    const over = await t.propose("cc_bill", { bill_id: bill, amount: 1, date: "2026-01-09", from_account_id: bank.id });
    expect((await t.confirm(over)).status).toBe(409);
    expect(await row("SELECT status FROM agent_proposal WHERE id = ?", over)).toEqual({ status: "pending" });
    expect((await made(t.u.household)).map((r) => r.name)).toEqual(["Car", "Credit card payment", "Credit card payment", "Rent"]);
    const listed = (await t.api("/recurring-list", {}, { token: t.u.access })).json.recurring[0];
    expect(listed).toMatchObject({ payment_count: 1, average_amount: 1000 });
  });

  it("cancels or turns around a waiting card, and numbers receipts by vendor and date", async () => {
    const t = await setup("swap@example.com", "swapper");
    const [from, to] = t.accounts;
    await run(
      "INSERT INTO agent_short_term_memory (household_id, user_id, session_id, part_id, role, content) VALUES (?, ?, ?, ?, 'assistant', 'Check it')",
      t.u.household, t.u.id, crypto.randomUUID(), crypto.randomUUID(),
    );
    const move = await t.propose("transfer", { date: "2026-01-05", name: "Top up", amount: 1000, from_account_id: from.id, to_account_id: to.id });
    await run("UPDATE agent_proposal SET card = ? WHERE id = ?", JSON.stringify({ account: "Bank", to_account: "Cash" }), move);
    const swapped = await t.api("/solms-swap", { id: move }, { token: t.u.access });
    expect(swapped.json.proposal).toMatchObject({ account: "Cash", to_account: "Bank", status: "pending" });
    expect((await t.api("/solms-cancel", { id: move, said: "never mind" }, { token: t.u.access })).json.reply).toBe("As you wish, nothing saved.");
    expect((await t.api("/solms-swap", { id: move }, { token: t.u.access })).status).toBe(409);
    expect((await rows("SELECT role, content FROM agent_short_term_memory WHERE user_id = ? ORDER BY id", t.u.id)).map((r) => r.content)).toEqual(["Check it", "never mind", "As you wish, nothing saved."]);
    const receipt = { account_id: from.id, date: "2026-12-03", vendor_name: "Fresh Mart", items: [{ name: "Milk", amount: 20, category_id: t.category.id }] };
    const one = await t.confirm(await t.propose("receipt", receipt));
    const two = await t.confirm(await t.propose("receipt", receipt));
    expect([one.json.receipt_id, two.json.receipt_id]).toEqual(["fresh_mart_031226_1", "fresh_mart_031226_2"]);
  });

  it("shows the cards with the reply in the history", async () => {
    const t = await setup("confirm5@example.com", "confirmer5");
    await run(
      "INSERT INTO agent_short_term_memory (household_id, user_id, session_id, part_id, role, content) VALUES (?, ?, ?, ?, 'assistant', 'Check it')",
      t.u.household, t.u.id, crypto.randomUUID(), crypto.randomUUID(),
    );
    const { id: messageId } = await row("SELECT max(id) AS id FROM agent_short_term_memory WHERE user_id = ?", t.u.id);
    const id = await t.propose("transaction", {});
    await run("UPDATE agent_proposal SET message_id = ?, card = ? WHERE id = ?", messageId, JSON.stringify({ title: "Coffee" }), id);
    const history = (await t.api("/solms-history", {}, { token: t.u.access })).json;
    expect(history.messages[0].proposals).toEqual([{ title: "Coffee", id, status: "pending" }]);
  });
});
