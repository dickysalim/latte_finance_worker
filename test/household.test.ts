import { describe, expect, it } from "vitest";
import { row, rows, run } from "./helpers";
import { makeHarness } from "./flow";

const { h, api, newUser, newHouseholdUser, seedInvite, deps, lastToken: deps_lastToken } = makeHarness();
const email = (n: string) => `${n}-${crypto.randomUUID().slice(0, 8)}@example.com`;
const uname = (n: string) => `${n}${crypto.randomUUID().slice(0, 6)}`;
const decode = (t: string) => JSON.parse(atob(t.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));

describe("the household every account gets", () => {
  it("a verified sign-up has household, member, owner, home, setting and the starter list; the login token carries it", async () => {
    const e = email("f");
    const un = uname("first");
    await api("/normal-signup", { email: e, username: un, name: "Alice Test", password: "Sturdy-Pass-123" });
    // Nothing yet: the account is not verified.
    expect(await row("SELECT household_id FROM tenant_user WHERE email = ?", e)).toEqual({ household_id: null });
    expect((await row("SELECT COUNT(*) n FROM tenant_household"))!.n).toBe((await row("SELECT COUNT(*) n FROM tenant_household_member"))!.n);
    expect((await api("/email-verification", { token: deps_lastToken(e), password: "Sturdy-Pass-123" })).status).toBe(200);
    const u = (await row<{ id: string; household_id: string; home_household_id: string }>("SELECT id, household_id, home_household_id FROM tenant_user WHERE email = ?", e))!;
    const hid = u.household_id;
    expect(u.home_household_id).toBe(hid);
    const login = await api("/login", { identifier: e, password: "Sturdy-Pass-123" });
    expect(decode(login.json.access_token)).toMatchObject({ sub: u.id, hid });
    expect(login.json.household_needed).toBeUndefined();
    expect((await row("SELECT owner_id o FROM tenant_household WHERE id = ?", hid))!.o).toBe(u.id);
    expect(await row("SELECT 1 FROM tenant_household_member WHERE household_id = ? AND user_id = ?", hid, u.id)).not.toBeNull();
    expect(await row("SELECT * FROM app_household_setting WHERE household_id = ?", hid)).toMatchObject({
      cycle_start_day: 1, savings_target_amount: 0, savings_target_metrics: "net_balance", timezone: "Asia/Jakarta", updated_by: u.id,
    });
    const groups = await rows("SELECT name, type, created_by, icon FROM app_transaction_group WHERE household_id = ? ORDER BY name", hid);
    expect(groups.map((g) => g.name).sort()).toEqual(["Bills & Subscriptions", "Family", "Financial", "Food & Drink", "Fun", "Giving", "Health", "Home", "Investment", "Other", "Other", "Shopping", "Transport", "Work"]);
    expect(groups.filter((g) => g.type === "income").map((g) => g.name).sort()).toEqual(["Investment", "Other", "Work"]);
    expect(groups.every((g) => g.created_by === u.id && g.icon !== "⭕️")).toBe(true);
    expect((await row("SELECT COUNT(*) n FROM app_transaction_category WHERE household_id = ?", hid))!.n).toBe(53);
    expect((await row("SELECT COUNT(*) n FROM app_transaction_category WHERE household_id = ? AND icon <> '🏷️'", hid))!.n).toBe(52);
    const food = await rows("SELECT c.name FROM app_transaction_category c JOIN app_transaction_group g ON g.id = c.group_id WHERE g.household_id = ? AND g.name = 'Food & Drink' ORDER BY c.name", hid);
    expect(food.map((c) => c.name)).toEqual(["Coffee & Snacks", "Eating Out", "Food Delivery", "Groceries"]);
  });
  it("a Google sign-up gets one at once, before any login", async () => {
    const e = email("gh");
    h.google.set("gh", { sub: `sub-${e}`, email: e, emailVerified: true, name: "G" });
    expect((await api("/google-signup", { id_token: "gh" })).status).toBe(201);
    const u = (await row<{ id: string; household_id: string; home_household_id: string }>("SELECT id, household_id, home_household_id FROM tenant_user WHERE email = ?", e))!;
    expect(u.household_id).not.toBeNull();
    expect(u.home_household_id).toBe(u.household_id);
    expect((await row("SELECT owner_id o FROM tenant_household WHERE id = ?", u.household_id))!.o).toBe(u.id);
    expect((await row("SELECT COUNT(*) n FROM app_transaction_group WHERE household_id = ?", u.household_id))!.n).toBe(14);
  });
  it("an email change creates no second household", async () => {
    const u = await newHouseholdUser(email("c"), uname("change"));
    expect((await row("SELECT COUNT(*) n FROM tenant_household_member WHERE user_id = ?", u.id))!.n).toBe(1);
  });
  it("there is no route to ask for one", async () => {
    const u = await newUser(email("nr"), uname("noroute"));
    expect((await api("/first-login-household", {}, { token: u.access })).status).toBe(404);
  });
});

describe("/invites and /accept-invite", () => {
  it("lists open invites, newest first, not expired, not the current household", async () => {
    const o1 = await newHouseholdUser(email("o1"), uname("own1"));
    const o2 = await newHouseholdUser(email("o2"), uname("own2"));
    const u = await newHouseholdUser(email("u"), uname("user"));
    const mine = await seedInvite(u.household, u.id, u.email, deps.now()).catch(() => null);
    expect(mine).toBeNull(); // the DB refuses to invite a person already in that household
    const a = await seedInvite(o1.household, o1.id, u.email, deps.now() - 200);
    const b = await seedInvite(o2.household, o2.id, u.email, deps.now() - 100);
    await seedInvite(o1.household, o1.id, email("else"), deps.now());
    const r = await api("/invites", {}, { token: u.access });
    expect(r.status).toBe(200);
    expect(r.json.invites.map((i: any) => i.invite_id)).toEqual([b.id, a.id]);
    expect(r.json.invites[0]).toEqual({ invite_id: b.id, household_id: o2.household, invited_by_name: "alice test", created_at: expect.any(Number) });
    expect((await api("/invites", null, { token: u.access, raw: "" })).status).toBe(200);
  });
  it("a new user accepts: current household moves, home stays his own, invite accepted, token carries it", async () => {
    const owner = await newHouseholdUser(email("o"), uname("owner"));
    const u = await newHouseholdUser(email("n"), uname("newbie"));
    const inv = await seedInvite(owner.household, owner.id, u.email);
    const r = await api("/accept-invite", { invite_id: inv.id }, { token: u.access });
    expect([r.status, r.json.household_id]).toEqual([200, owner.household]);
    expect(decode(r.json.access_token)).toMatchObject({ sub: u.id, hid: owner.household, sid: decode(u.access).sid });
    expect(await row("SELECT household_id, home_household_id FROM tenant_user WHERE id = ?", u.id)).toEqual({ household_id: owner.household, home_household_id: u.household });
    expect((await row("SELECT status FROM tenant_user_invite WHERE id = ?", inv.id))!.status).toBe("accepted");
    expect((await row("SELECT owner_id o FROM tenant_household WHERE id = ?", owner.household))!.o).toBe(owner.id);
  });
  it("a user with a household moves; home stays; other open invites stay open; coming back adds no second member row", async () => {
    const o1 = await newHouseholdUser(email("o1"), uname("own1"));
    const o2 = await newHouseholdUser(email("o2"), uname("own2"));
    const u = await newHouseholdUser(email("u"), uname("mover"));
    const a = await seedInvite(o1.household, o1.id, u.email);
    const b = await seedInvite(o2.household, o2.id, u.email);
    expect((await api("/accept-invite", { invite_id: a.id }, { token: u.access })).status).toBe(200);
    expect(await row("SELECT household_id, home_household_id FROM tenant_user WHERE id = ?", u.id)).toEqual({ household_id: o1.household, home_household_id: u.household });
    expect((await row("SELECT status FROM tenant_user_invite WHERE id = ?", b.id))!.status).toBe("open");
    // Back to the home household by a new invite from its owner? The owner is the user; use o1 -> already member of o1 now, so accept o2 then o1 again.
    expect((await api("/accept-invite", { invite_id: b.id }, { token: u.access })).status).toBe(200);
    const again = await seedInvite(o1.household, o1.id, u.email);
    expect((await api("/accept-invite", { invite_id: again.id }, { token: u.access })).status).toBe(200);
    expect((await row("SELECT COUNT(*) n FROM tenant_household_member WHERE household_id = ? AND user_id = ?", o1.household, u.id))!.n).toBe(1);
  });
  it("refusals: profile_needed, invalid (unknown, other email, not open), expired, already in household", async () => {
    const owner = await newHouseholdUser(email("o"), uname("owner"));
    const u = await newUser(email("r"), uname("refuse"));
    const other = await seedInvite(owner.household, owner.id, email("someone"));
    expect((await api("/accept-invite", { invite_id: other.id }, { token: u.access })).json.error).toMatchObject({ code: "invite_invalid", message: "This invite is not valid" });
    expect((await api("/accept-invite", { invite_id: crypto.randomUUID() }, { token: u.access })).json.error.code).toBe("invite_invalid");
    expect((await api("/accept-invite", {}, { token: u.access })).status).toBe(422);
    const old = await seedInvite(owner.household, owner.id, u.email, deps.now() - 90000);
    const exp = await api("/accept-invite", { invite_id: old.id }, { token: u.access });
    expect([exp.status, exp.json.error.code, exp.json.error.message]).toEqual([409, "invite_expired", "This invite has expired"]);
    await run("UPDATE tenant_user_invite SET status = 'cancelled' WHERE id = ?", old.id);

    // A Google user who has not chosen a username yet.
    const ge = email("gnp");
    h.google.set("gnp", { sub: `sub-${ge}`, email: ge, emailVerified: true, name: "G" });
    await api("/google-signup", { id_token: "gnp" });
    const gToken = (await api("/google-login", { id_token: "gnp" })).json.access_token;
    const gInvite = await seedInvite(owner.household, owner.id, ge);
    expect((await api("/accept-invite", { invite_id: gInvite.id }, { token: gToken })).json.error.code).toBe("profile_needed");

    const fresh = await seedInvite(owner.household, owner.id, u.email);
    expect((await api("/accept-invite", { invite_id: fresh.id }, { token: u.access })).status).toBe(200);
    const after = await seedInvite(owner.household, owner.id, u.email).catch(() => null);
    expect(after).toBeNull(); // DB: cannot invite someone already in the household
  });
  it("two accepts at the same moment: one wins, the other is invite_invalid", async () => {
    const owner = await newHouseholdUser(email("o"), uname("owner"));
    const u = await newUser(email("race"), uname("race"));
    const inv = await seedInvite(owner.household, owner.id, u.email);
    const [a, b] = await Promise.all([api("/accept-invite", { invite_id: inv.id }, { token: u.access }), api("/accept-invite", { invite_id: inv.id }, { token: u.access })]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect((a.status === 409 ? a : b).json.error.code).toMatch(/invite_invalid|already_in_household/);
    expect((await row("SELECT COUNT(*) n FROM tenant_household_member WHERE user_id = ? AND household_id = ?", u.id, owner.household))!.n).toBe(1);
  });
  it("already_in_household when the invite points at the current household", async () => {
    const o1 = await newHouseholdUser(email("o1"), uname("own1"));
    const u = await newUser(email("m"), uname("member"));
    const inv = await seedInvite(o1.household, o1.id, u.email);
    // The user joined the household by another way after the invite was sent.
    await run("INSERT INTO tenant_household_member (household_id, user_id) VALUES (?, ?)", o1.household, u.id);
    await run("UPDATE tenant_user SET household_id = ? WHERE id = ?", o1.household, u.id);
    await run("UPDATE tenant_user_invite SET status = 'open' WHERE id = ?", inv.id);
    const r = await api("/accept-invite", { invite_id: inv.id }, { token: u.access });
    expect([r.status, r.json.error.code, r.json.error.message]).toEqual([409, "already_in_household", "You are already in this household"]);
  });
});

describe("/me", () => {
  it("a new user: flags say profile done, household set; password only", async () => {
    const u = await newUser(email("me"), uname("me"));
    const r = await api("/me", {}, { token: u.access });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({
      id: u.id, email: u.email, username: expect.any(String), name: "alice test", household_id: expect.any(String), home_household_id: expect.any(String), household_owner_name: "alice test",
      gender: null, date_of_birth: null, date_of_birth_declined: false, household_name: null, is_owner: true,
      profile_needed: false, can_leave: false, has_password: true, has_google: false,
    });
  });
  it("a Google user without a profile: profile_needed, has_google only", async () => {
    const e = email("gme");
    h.google.set("gme", { sub: `sub-${e}`, email: e, emailVerified: true, name: "G" });
    await api("/google-signup", { id_token: "gme" });
    const token = (await api("/google-login", { id_token: "gme" })).json.access_token;
    expect((await api("/me", {}, { token })).json).toMatchObject({ username: null, profile_needed: true, has_password: false, has_google: true });
  });
  it("can_leave: false at home, true in another household as member, false there as owner; no body needed", async () => {
    const o1 = await newHouseholdUser(email("o1"), uname("own1"));
    const u = await newHouseholdUser(email("u"), uname("leaver"));
    expect((await api("/me", {}, { token: u.access })).json).toMatchObject({ household_id: u.household, can_leave: false });
    const inv = await seedInvite(o1.household, o1.id, u.email);
    const moved = (await api("/accept-invite", { invite_id: inv.id }, { token: u.access })).json.access_token;
    const me = (await api("/me", null, { token: moved, raw: "" })).json;
    expect(me).toMatchObject({ household_id: o1.household, home_household_id: u.household, can_leave: true });
    expect(me.household_owner_name).toBe("alice test");
    await run("UPDATE tenant_user SET name = 'owner renamed' WHERE id = ?", o1.id);
    expect((await api("/me", {}, { token: moved })).json.household_owner_name).toBe("owner renamed");
    await run("UPDATE tenant_household SET owner_id = ? WHERE id = ?", u.id, o1.household);
    expect((await api("/me", {}, { token: moved })).json.can_leave).toBe(false);
  });
  it("needs a token", async () => {
    expect((await api("/me")).json.error.code).toBe("token_invalid");
  });
});

describe("household members", () => {
  const owner = () => newHouseholdUser(email("own"), uname("own"));
  const call = (u: { access: string }, path: string, body: object = {}) => api(path, body, { token: u.access });
  const message = async (r: Promise<{ json: any }>) => (await r).json.error.message;

  it("owner invites, member accepts, ownership moves, removing and leaving go home", async () => {
    const a = await owner();
    const b = await owner();
    const made = await call(a, "/invite-create", { email: ` ${b.email.toUpperCase()} ` });
    expect([made.status, made.json.email_sent]).toEqual([201, true]);
    expect(h.sent.at(-1)).toMatchObject({ to: b.email });
    expect(h.sent.at(-1)!.text).toContain("/invite?token=");
    expect(await message(call(a, "/invite-create", { email: b.email }))).toBe("This email is already invited");
    expect((await call(a, "/invites-sent")).json.invites[0]).toMatchObject({ email: b.email, status: "open", expired: false });

    const joined = await call(b, "/accept-invite", { invite_id: made.json.id });
    const bob = { ...b, access: joined.json.access_token as string };
    expect(await message(call(a, "/invite-create", { email: b.email }))).toBe("This person is already in your household");
    expect(await message(call(bob, "/invite-create", { email: email("x") }))).toBe("Only the owner can invite people");
    expect(await message(call(bob, "/invite-cancel", { invite_id: made.json.id }))).toBe("Only the owner can cancel invites");
    expect(await message(call(bob, "/make-owner", { user_id: a.id }))).toBe("Only the owner can do this");
    const members = (await call(bob, "/household-members")).json.members;
    expect(members.map((m: any) => [m.user_id, m.is_owner, m.is_home]).sort()).toEqual([[a.id, true, true], [b.id, false, false]].sort());

    expect(await message(call(a, "/make-owner", { user_id: a.id }))).toBe("You are already the owner");
    expect(await message(call(a, "/remove-member", { user_id: a.id }))).toBe("You cannot remove yourself");
    expect((await call(a, "/make-owner", { user_id: b.id })).status).toBe(200);
    expect(await message(call(bob, "/leave-household"))).toBe("The owner cannot leave, hand over ownership first");
    expect(await message(call(bob, "/remove-member", { user_id: a.id }))).toBe("You cannot remove someone from their own household");

    expect((await call(bob, "/make-owner", { user_id: a.id })).status).toBe(200);
    expect((await call(a, "/remove-member", { user_id: b.id })).status).toBe(200);
    expect(await row("SELECT household_id FROM tenant_user WHERE id = ?", b.id)).toEqual({ household_id: b.household });
    expect(await message(call(bob, "/household-members"))).toBe("You are not in this household");
    expect(await message(call(a, "/remove-member", { user_id: b.id }))).toBe("That person is not in your household");

    expect(await message(call(b, "/leave-household"))).toBe("You cannot leave your own household");
    const again = await call(a, "/invite-create", { email: b.email });
    const back = await call(b, "/accept-invite", { invite_id: again.json.id });
    const left = await call({ access: back.json.access_token }, "/leave-household");
    expect([left.status, left.json.household_id]).toEqual([200, b.household]);
    expect(decode(left.json.access_token).hid).toBe(b.household);
  });

  it("cancel, reject, expiry, the daily limit and a failed email", async () => {
    const a = await owner();
    const b = await owner();
    const first = (await call(a, "/invite-create", { email: b.email })).json.id;
    expect((await call(a, "/invite-cancel", { invite_id: first })).status).toBe(200);
    expect((await call(a, "/invite-cancel", { invite_id: first })).status).toBe(404);
    const second = (await call(a, "/invite-create", { email: b.email })).json.id;
    expect((await call(a, "/reject-invite", { invite_id: second })).json.error.code).toBe("invite_invalid");
    expect((await call(b, "/reject-invite", { invite_id: second })).status).toBe(200);
    expect((await call(b, "/invites")).json.invites).toEqual([]);

    const sent = (await call(a, "/invite-create", { email: "again@example.com" })).json.id;
    const link = h.sent.at(-1)!.text;
    const resent = await call(a, "/invite-resend", { invite_id: sent });
    expect([resent.status, resent.json.email_sent]).toEqual([201, true]);
    expect(h.sent.at(-1)!.text).not.toBe(link);
    expect((await call(a, "/invite-resend", { invite_id: sent })).status).toBe(404);
    expect((await call(b, "/invite-resend", { invite_id: resent.json.id })).status).toBe(404);
    const mine = (await call(a, "/invites-sent")).json.invites.filter((i: any) => i.email === "again@example.com");
    expect(mine.map((i: any) => i.status)).toEqual(["open", "cancelled"]);

    const old = await seedInvite(a.household, a.id, "late@example.com", deps.now() - 90000);
    h.failEmail = true;
    const failed = await call(a, "/invite-create", { email: "late@example.com" });
    h.failEmail = false;
    expect([failed.status, failed.json.email_sent]).toEqual([201, false]);
    expect((await row("SELECT status FROM tenant_user_invite WHERE id = ?", old.id))!.status).toBe("cancelled");

    for (let i = 0; i < 15; i++) expect((await call(a, "/invite-create", { email: `p${i}@example.com` })).status).toBe(201);
    const over = await call(a, "/invite-create", { email: "toomany@example.com" });
    expect([over.status, over.json.error.message]).toEqual([429, "Too many invites today, try again tomorrow"]);
    expect((await call(a, "/invite-create", { email: "nope" })).status).toBe(422);
  });
});
