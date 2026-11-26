import { describe, expect, it } from "vitest";
import { row, run } from "./helpers";
import { makeHarness } from "./flow";

const { api, newUser } = makeHarness();
const email = () => `pro-${crypto.randomUUID().slice(0, 8)}@example.com`;
const uname = () => `pro${crypto.randomUUID().slice(0, 6)}`;

describe("/profile-update", () => {
  it("needs a login", async () => {
    expect((await api("/profile-update", { name: "Alice" })).status).toBe(401);
  });

  it("saves the cleaned name and username, and login by the new username works", async () => {
    const u = await newUser(email(), uname());
    const next = uname();
    expect((await api("/profile-update", { name: "  Bob   Smith ", username: next.toUpperCase() }, { token: u.access })).status).toBe(200);
    expect(await row("SELECT name, username FROM tenant_user WHERE id = ?", u.id)).toEqual({ name: "bob smith", username: next });
    expect((await api("/login", { identifier: next, password: u.password })).status).toBe(200);
  });

  it("refuses a taken username, bad values and an empty body", async () => {
    const taken = uname();
    await newUser(email(), taken);
    const u = await newUser(email(), uname());
    const res = await api("/profile-update", { username: taken }, { token: u.access });
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe("username_taken");
    expect((await api("/profile-update", { name: "1" }, { token: u.access })).status).toBe(422);
    expect((await api("/profile-update", {}, { token: u.access })).status).toBe(422);
  });
});

describe("gender, date of birth and household name", () => {
  it("saves and reads back gender and date of birth, and declining empties the date", async () => {
    const u = await newUser(email(), uname());
    const send = (body: object) => api("/profile-update", body, { token: u.access });
    const me = async () => (await api("/me", {}, { token: u.access })).json;
    expect(await me()).toMatchObject({ gender: null, date_of_birth: null, date_of_birth_declined: false, household_name: null, is_owner: true });
    expect((await send({ gender: "female", date_of_birth: "1990-02-28" })).status).toBe(200);
    expect(await me()).toMatchObject({ gender: "female", date_of_birth: "1990-02-28", date_of_birth_declined: false });
    expect((await send({ gender: "prefer_not_to_say", date_of_birth_declined: true })).status).toBe(200);
    expect(await me()).toMatchObject({ gender: "prefer_not_to_say", date_of_birth: null, date_of_birth_declined: true });
    expect((await send({ date_of_birth: "2000-01-01", date_of_birth_declined: false })).status).toBe(200);
    expect(await me()).toMatchObject({ date_of_birth: "2000-01-01", date_of_birth_declined: false });
    for (const bad of [{ gender: "x" }, { date_of_birth: "1990-02-30" }, { date_of_birth: "1899-12-31" }, { date_of_birth: "2999-01-01" }, { date_of_birth: "1990-01-01", date_of_birth_declined: true }]) {
      expect((await send(bad)).status, JSON.stringify(bad)).toBe(422);
    }
  });

  it("lets only the owner name the household, and an empty name clears it", async () => {
    const owner = await newUser(email(), uname());
    const rename = (name: string) => api("/household-update", { name }, { token: owner.access });
    const named = async () => (await api("/me", {}, { token: owner.access })).json.household_name;
    expect((await rename("  The   Latte House ")).status).toBe(200);
    expect(await named()).toBe("The Latte House");
    expect((await rename("x".repeat(41))).status).toBe(422);
    expect((await rename("")).status).toBe(200);
    expect(await named()).toBeNull();
    await run("UPDATE tenant_household SET owner_id = NULL WHERE id = (SELECT household_id FROM tenant_user WHERE id = ?)", owner.id);
    expect((await rename("Nope")).status).toBe(403);
  });
});
