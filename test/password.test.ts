import { describe, expect, it } from "vitest";
import { row, run } from "./helpers";
import { makeHarness } from "./flow";

const { api, newUser, newHouseholdUser } = makeHarness();
const email = () => `pw-${crypto.randomUUID().slice(0, 8)}@example.com`;
const uname = () => `pw${crypto.randomUUID().slice(0, 6)}`;
const NEXT = "Another-Pass-456";

describe("/change-password", () => {
  it("checks the current and the new password", async () => {
    const u = await newUser(email(), uname());
    expect((await api("/change-password", {})).status).toBe(401);
    const wrong = await api("/change-password", { current_password: "Wrong-Pass-1", new_password: NEXT }, { token: u.access });
    expect([wrong.status, wrong.json.error.code]).toEqual([409, "wrong_password"]);
    expect((await api("/change-password", { current_password: u.password, new_password: "short" }, { token: u.access })).status).toBe(422);
  });

  it("changes it, keeps this session and ends the others", async () => {
    const u = await newUser(email(), uname());
    const other = (await api("/login", { identifier: u.email, password: u.password })).json.refresh_token;
    expect((await api("/change-password", { current_password: u.password, new_password: NEXT }, { token: u.access })).status).toBe(200);
    expect((await api("/refresh", { refresh_token: other })).status).toBe(401);
    expect((await api("/refresh", { refresh_token: u.refresh })).status).toBe(200);
    expect((await api("/login", { identifier: u.email, password: NEXT })).status).toBe(200);
  });
});

describe("/deactivate-account", () => {
  it("needs the password", async () => {
    const u = await newUser(email(), uname());
    expect((await api("/deactivate-account", { current_password: "Wrong-Pass-1" }, { token: u.access })).status).toBe(409);
    expect((await row("SELECT is_active a FROM tenant_user WHERE id = ?", u.id))!.a).toBe(1);
  });

  it("closes the account, ends sessions and passes ownership to a member who is in the household", async () => {
    const owner = await newHouseholdUser(email(), uname());
    const member = await newHouseholdUser(email(), uname());
    await run("INSERT INTO tenant_household_member (household_id, user_id, created_at) VALUES (?, ?, unixepoch())", owner.household, member.id);
    await run("UPDATE tenant_user SET household_id = ? WHERE id = ?", owner.household, member.id);
    expect((await api("/deactivate-account", { current_password: owner.password }, { token: owner.access })).status).toBe(200);
    expect((await row("SELECT is_active a FROM tenant_user WHERE id = ?", owner.id))!.a).toBe(0);
    expect((await row("SELECT owner_id o FROM tenant_household WHERE id = ?", owner.household))!.o).toBe(member.id);
    expect((await api("/refresh", { refresh_token: owner.refresh })).status).toBeGreaterThanOrEqual(401);
    expect((await api("/login", { identifier: owner.email, password: owner.password })).status).toBe(403);
  });
});
