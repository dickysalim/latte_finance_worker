import { describe, expect, it } from "vitest";
import { row } from "./helpers";
import { makeHarness } from "./flow";

const { api, newHouseholdUser } = makeHarness();
const email = () => `set-${crypto.randomUUID().slice(0, 8)}@example.com`;
const uname = () => `set${crypto.randomUUID().slice(0, 6)}`;

describe("/setting-get and /setting-update", () => {
  it("needs a login", async () => {
    expect((await api("/setting-get", {})).status).toBe(401);
    expect((await api("/setting-update", { cycle_start_day: 2 })).status).toBe(401);
  });

  it("reads the defaults, then saves only what was sent", async () => {
    const u = await newHouseholdUser(email(), uname());
    const get = async () => (await api("/setting-get", {}, { token: u.access })).json;
    expect(await get()).toEqual({ cycle_start_day: 1, savings_target_amount: 0, savings_target_metrics: "net_balance", timezone: "Asia/Jakarta" });
    expect((await api("/setting-update", { cycle_start_day: 25, savings_target_metrics: "net_worth" }, { token: u.access })).status).toBe(200);
    expect(await get()).toEqual({ cycle_start_day: 25, savings_target_amount: 0, savings_target_metrics: "net_worth", timezone: "Asia/Jakarta" });
    expect((await row("SELECT updated_by b FROM app_household_setting WHERE household_id = ?", u.household))!.b).toBe(u.id);
  });

  it("refuses bad values and an empty body", async () => {
    const u = await newHouseholdUser(email(), uname());
    const bad = await api("/setting-update", { cycle_start_day: 32, savings_target_amount: -1, savings_target_metrics: "x", timezone: "Mars/Base" }, { token: u.access });
    expect(bad.status).toBe(422);
    expect(Object.keys(bad.json.error.fields).sort()).toEqual(["cycle_start_day", "savings_target_amount", "savings_target_metrics", "timezone"]);
    expect((await api("/setting-update", {}, { token: u.access })).status).toBe(422);
  });
});
