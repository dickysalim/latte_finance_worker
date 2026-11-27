import { describe, expect, it } from "vitest";
import { row, run } from "./helpers";
import { makeHarness } from "./flow";

const { api, newHouseholdUser } = makeHarness();
const user = () => newHouseholdUser(`cat-${crypto.randomUUID().slice(0, 8)}@example.com`, `cat${crypto.randomUUID().slice(0, 6)}`);
const groupsOf = async (token: string) => (await api("/category-list", {}, { token })).json.groups as any[];

describe("/group-create and /category-create", () => {
  it("add a group with its icon and a category under it", async () => {
    const u = await user();
    const group = await api("/group-create", { name: " Garden ", type: "expense", icon: "🌱" }, { token: u.access });
    expect(group.status).toBe(201);
    expect((await api("/category-create", { group_id: group.json.id, name: "Plants", icon: "🪴" }, { token: u.access })).status).toBe(201);
    const found = (await groupsOf(u.access)).find((g) => g.id === group.json.id);
    expect(found).toMatchObject({ name: "Garden", type: "expense", icon: "🌱", categories: [{ name: "Plants", icon: "🪴" }] });
  });

  it("refuse a taken name, bad values and another household's group", async () => {
    const u = await user();
    const other = await user();
    const home = (await groupsOf(u.access)).find((g) => g.name === "Home");
    expect((await api("/group-create", { name: "home", type: "expense" }, { token: u.access })).json.error.message).toBe("Group name already used");
    expect((await api("/group-create", { name: "Home", type: "income" }, { token: u.access })).status).toBe(201);
    expect((await api("/category-create", { group_id: home.id, name: "salary" }, { token: u.access })).json.error.message).toBe("Category name already used");
    expect((await api("/category-create", { group_id: home.id, name: "Mine" }, { token: other.access })).json.error.message).toBe("Group not found");
    for (const body of [{ name: " ", type: "expense" }, { name: "X", type: "both" }, { name: "X", type: "expense", icon: " " }]) {
      expect((await api("/group-create", body, { token: u.access })).status).toBe(422);
    }
    expect((await api("/category-create", { group_id: home.id, name: "Y", icon: " " }, { token: u.access })).status).toBe(422);
    expect(home.categories.find((c: any) => c.name === "Electricity").icon).toBe("⚡");
    expect((await api("/category-create", { group_id: home.id, name: "x".repeat(61) }, { token: u.access })).status).toBe(422);
  });
});

describe("group colours", () => {
  it("starter groups have one, a new group takes the picked one, and it can be changed", async () => {
    const u = await user();
    expect((await groupsOf(u.access)).every((g) => /^#[0-9A-F]{6}$/.test(g.color))).toBe(true);
    const id = (await api("/group-create", { name: "Garden", type: "expense", color: "#B2F2BB" }, { token: u.access })).json.id;
    const found = async () => (await groupsOf(u.access)).find((g) => g.id === id);
    expect((await found()).color).toBe("#B2F2BB");
    expect((await api("/group-update", { id, color: "#A5D8FF" }, { token: u.access })).status).toBe(200);
    expect(await found()).toMatchObject({ name: "Garden", color: "#A5D8FF" });
    expect((await api("/group-update", { id, color: "red" }, { token: u.access })).status).toBe(422);
    expect((await api("/group-update", { id, type: "income" }, { token: u.access })).json.error.message).toBe("Group type cannot change");
    expect((await api("/group-update", { id, name: "home" }, { token: u.access })).json.error.message).toBe("Group name already used");
    expect((await api("/group-update", { id, color: "#FFC9C9" }, { token: (await user()).access })).status).toBe(404);
  });
});

describe("/category-update", () => {
  it("renames, changes the icon and moves within the same type only", async () => {
    const u = await user();
    const before = await groupsOf(u.access);
    const home = before.find((g) => g.name === "Home");
    const fun = before.find((g) => g.name === "Fun");
    const work = before.find((g) => g.name === "Work");
    const rent = home.categories.find((c: any) => c.name === "Rent");
    const update = (body: object, token = u.access) => api("/category-update", { id: rent.id, ...body }, { token });
    expect((await update({ name: " Lease ", icon: "🏡", group_id: fun.id })).status).toBe(200);
    const moved = (await groupsOf(u.access)).find((g) => g.id === fun.id).categories.find((c: any) => c.id === rent.id);
    expect(moved).toMatchObject({ name: "Lease", icon: "🏡" });
    expect((await update({ name: "lease" })).status).toBe(200);
    expect((await update({ name: "water" })).json.error.message).toBe("Category name already used");
    expect((await update({ group_id: work.id })).json.error.message).toBe("A category can only move to a group of the same type");
    expect((await update({ icon: " " })).status).toBe(422);
    expect((await update({ name: "X" }, (await user()).access)).json.error.message).toBe("Category not found");
  });
});

describe("/category-delete and /group-delete", () => {
  const home = async (token: string) => (await groupsOf(token)).find((g) => g.name === "Home");
  const budget = (column: "category_id" | "group_id", target: string, table: string) =>
    run(
      `INSERT INTO app_budget (created_by, updated_by, household_id, ${column}, start_date, amount)
       SELECT created_by, updated_by, household_id, id, '2026-01-01', 100 FROM ${table} WHERE id = ?`,
      target,
    );

  it("deletes a category, keeps the row and frees its name", async () => {
    const u = await user();
    const other = await user();
    const group = await home(u.access);
    const rent = group.categories.find((c: any) => c.name === "Rent");
    expect((await api("/category-delete", { id: rent.id }, { token: other.access })).status).toBe(404);
    expect((await api("/category-delete", { id: rent.id }, { token: u.access })).status).toBe(200);
    expect((await home(u.access)).categories.map((c: any) => c.name)).not.toContain("Rent");
    expect((await row("SELECT is_active FROM app_transaction_category WHERE id = ?", rent.id))!.is_active).toBe(0);
    expect((await api("/category-delete", { id: rent.id }, { token: u.access })).status).toBe(404);
    expect((await api("/category-create", { group_id: group.id, name: "Rent" }, { token: u.access })).status).toBe(201);
  });

  it("is blocked by a budget on the category", async () => {
    const u = await user();
    const rent = (await home(u.access)).categories.find((c: any) => c.name === "Rent");
    await budget("category_id", rent.id, "app_transaction_category");
    expect((await api("/category-delete", { id: rent.id }, { token: u.access })).json.error.message).toBe("This category is used by a budget, a recurring bill or a loan, change them first");
  });

  it("deletes a group only once it has no categories and no budget", async () => {
    const u = await user();
    const other = await user();
    const remove = (id: string, token = u.access) => api("/group-delete", { id }, { token });
    expect((await remove((await home(u.access)).id)).json.error.message).toBe("Move or delete its categories first");
    const id = (await api("/group-create", { name: "Garden", type: "expense" }, { token: u.access })).json.id;
    expect((await remove(id, other.access)).status).toBe(404);
    await budget("group_id", id, "app_transaction_group");
    expect((await remove(id)).json.error.message).toBe("This group has a budget, delete the budget first");
    await run("UPDATE app_budget SET is_active = 0 WHERE group_id = ?", id);
    expect((await remove(id)).status).toBe(200);
    expect((await groupsOf(u.access)).map((g) => g.id)).not.toContain(id);
    expect((await remove(id)).status).toBe(404);
    expect((await api("/group-create", { name: "Garden", type: "expense" }, { token: u.access })).status).toBe(201);
  });
});
