import { Hono } from "hono";
import type { AppEnv } from "../lib/http";
import { readBody } from "../lib/body";
import { conflict, forbidden, mapDbError, notFound } from "../lib/errors";
import { isGroupColor } from "../lib/groupColors";
import { newId } from "../lib/crypto";
import { runBatch } from "../lib/accounts";
import { failOnFields, requiredString } from "../lib/validate";
import { requireAuth } from "../lib/auth";

export const category = new Hono<AppEnv>();

type Row = { group_id: string; group_name: string; type: "expense" | "income"; icon: string; color: string; id: string | null; name: string | null; category_icon: string | null; is_active: number | null; has_budget: number; used: number };

/** SQL: true when a budget, recurring item or loan uses the category. */
const CATEGORY_USED = (household: string, id: string) =>
  `(EXISTS (SELECT 1 FROM app_budget WHERE household_id = ${household} AND category_id = ${id} AND is_active = 1)
    OR EXISTS (SELECT 1 FROM app_recurring_transaction WHERE household_id = ${household} AND category_id = ${id} AND is_active = 1)
    OR EXISTS (SELECT 1 FROM app_loan WHERE household_id = ${household} AND category_id = ${id} AND is_active = 1))`;

// ------------------------------------------------------------------ /category-list
category.post("/category-list", requireAuth, async (c) => {
  const body = await readBody(c, true);
  const hid = c.get("auth").hid;
  if (!hid) throw forbidden("Please complete first login first");
  const rows = await c.env.DB.prepare(
    `SELECT g.id AS group_id, g.name AS group_name, g.type, g.icon, g.color, k.id, k.name, k.icon AS category_icon, k.is_active,
            EXISTS (SELECT 1 FROM app_budget b WHERE b.household_id = g.household_id AND b.group_id = g.id AND b.is_active = 1) AS has_budget,
            ${CATEGORY_USED("k.household_id", "k.id")} AS used
     FROM app_transaction_group g
     LEFT JOIN app_transaction_category k ON k.household_id = g.household_id AND k.group_id = g.id AND (k.is_active = 1 OR ?)
     WHERE g.household_id = ? AND g.is_active = 1
     ORDER BY g.type, g.name COLLATE NOCASE, g.id, k.name COLLATE NOCASE, k.id`,
  )
    .bind(body.include_deleted === true ? 1 : 0, hid)
    .all<Row>();

  const groups: { id: string; name: string; type: Row["type"]; icon: string; color: string; has_budget: boolean; categories: { id: string; name: string; icon: string; is_active: boolean; used: boolean }[] }[] = [];
  for (const r of rows.results) {
    let group = groups[groups.length - 1];
    if (group?.id !== r.group_id) groups.push((group = { id: r.group_id, name: r.group_name, type: r.type, icon: r.icon, color: r.color, has_budget: r.has_budget === 1, categories: [] }));
    // `used`: a budget, recurring item or loan holds on to it, so it cannot be deleted.
    if (r.id !== null) group.categories.push({ id: r.id, name: r.name!, icon: r.category_icon!, is_active: r.is_active === 1, used: r.used === 1 });
  }
  return c.json({ groups });
});

const nameOf = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const nameCheck = (name: string) => (name.length >= 1 && name.length <= 60 ? null : "Name must be 1 to 60 characters");

const sent = (v: unknown) => v !== undefined && v !== null;
const iconCheck = (icon: string) => (icon.length >= 1 && icon.length <= 16 ? null : "Pick an icon");
const colorCheck = (color: unknown) => (!sent(color) || isGroupColor(color) ? null : "Pick a color");
const nameTaken = (db: D1Database, hid: string, type: string, name: string, except: string) =>
  db
    .prepare("SELECT 1 FROM app_transaction_group WHERE household_id = ? AND is_active = 1 AND type = ? AND name = ? COLLATE NOCASE AND id <> ?")
    .bind(hid, type, name, except)
    .first();

// ------------------------------------------------------------------ /group-create
category.post("/group-create", requireAuth, async (c) => {
  const body = await readBody(c);
  const { uid, hid } = c.get("auth");
  if (!hid) throw forbidden("Please complete first login first");
  const db = c.env.DB;
  const now = c.get("deps").now();

  const name = nameOf(body.name);
  const type = body.type === "expense" || body.type === "income" ? body.type : null;
  failOnFields({
    name: nameCheck(name),
    type: type ? null : "Type must be expense or income",
    icon: !sent(body.icon) ? null : iconCheck(nameOf(body.icon)),
    color: colorCheck(body.color),
  });
  if (await nameTaken(db, hid, type!, name, "")) throw conflict("group_name_taken", "Group name already used");

  const id = newId();
  // Icon and colour have column defaults, so each is only named when it was sent.
  const extra = [
    ...(sent(body.icon) ? [["icon", nameOf(body.icon)]] : []),
    ...(sent(body.color) ? [["color", body.color as string]] : []),
  ];
  const stmt = db
    .prepare(
      `INSERT INTO app_transaction_group (id, created_at, created_by, household_id, is_active, updated_at, updated_by, name, type${extra.map(([k]) => `, ${k}`).join("")})
       VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?${", ?".repeat(extra.length)})`,
    )
    .bind(id, now, uid, hid, now, uid, name, type, ...extra.map(([, v]) => v));
  await runBatch(db, [stmt], mapDbError);
  return c.json({ id }, 201);
});

// ------------------------------------------------------------------ /group-update
category.post("/group-update", requireAuth, async (c) => {
  const body = await readBody(c);
  const { uid, hid } = c.get("auth");
  if (!hid) throw forbidden("Please complete first login first");
  failOnFields({ id: requiredString(body.id, "Group is required") });
  const db = c.env.DB;

  const found = await db
    .prepare("SELECT type, name, icon, color FROM app_transaction_group WHERE household_id = ? AND id = ? AND is_active = 1")
    .bind(hid, body.id)
    .first<{ type: Row["type"]; name: string; icon: string; color: string }>();
  if (!found) throw notFound("Group not found");
  if (sent(body.type) && body.type !== found.type) throw conflict("group_type_fixed", "Group type cannot change");

  const name = sent(body.name) ? nameOf(body.name) : found.name;
  const icon = sent(body.icon) ? nameOf(body.icon) : found.icon;
  failOnFields({
    name: !sent(body.name) ? null : nameCheck(name),
    icon: !sent(body.icon) ? null : iconCheck(icon),
    color: colorCheck(body.color),
  });
  if (sent(body.name) && (await nameTaken(db, hid, found.type, name, body.id as string))) throw conflict("group_name_taken", "Group name already used");

  const stmt = db
    .prepare("UPDATE app_transaction_group SET name = ?, icon = ?, color = ?, updated_at = ?, updated_by = ? WHERE household_id = ? AND id = ?")
    .bind(name, icon, sent(body.color) ? body.color : found.color, c.get("deps").now(), uid, hid, body.id);
  await runBatch(db, [stmt], mapDbError);
  return c.json({});
});

// ------------------------------------------------------------------ /category-create
category.post("/category-create", requireAuth, async (c) => {
  const body = await readBody(c);
  const { uid, hid } = c.get("auth");
  if (!hid) throw forbidden("Please complete first login first");
  const db = c.env.DB;
  const now = c.get("deps").now();

  const name = nameOf(body.name);
  failOnFields({
    name: nameCheck(name),
    group_id: requiredString(body.group_id, "Group is required"),
    icon: !sent(body.icon) ? null : iconCheck(nameOf(body.icon)),
  });

  const group = await db
    .prepare("SELECT 1 FROM app_transaction_group WHERE household_id = ? AND id = ? AND is_active = 1")
    .bind(hid, body.group_id)
    .first();
  if (!group) throw notFound("Group not found");
  // Names are unique across the whole household, not per group.
  const taken = await db
    .prepare("SELECT 1 FROM app_transaction_category WHERE household_id = ? AND is_active = 1 AND name = ? COLLATE NOCASE")
    .bind(hid, name)
    .first();
  if (taken) throw conflict("category_name_taken", "Category name already used");

  const id = newId();
  // The icon has a column default, so it is only named when it was sent.
  const icon = sent(body.icon) ? [nameOf(body.icon)] : [];
  const stmt = db
    .prepare(
      `INSERT INTO app_transaction_category (id, created_at, created_by, household_id, is_active, updated_at, updated_by, group_id, name${icon.length ? ", icon" : ""})
       VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?${", ?".repeat(icon.length)})`,
    )
    .bind(id, now, uid, hid, now, uid, body.group_id, name, ...icon);
  await runBatch(db, [stmt], mapDbError);
  return c.json({ id }, 201);
});

// ------------------------------------------------------------------ /category-update
category.post("/category-update", requireAuth, async (c) => {
  const body = await readBody(c);
  const { uid, hid } = c.get("auth");
  if (!hid) throw forbidden("Please complete first login first");
  failOnFields({ id: requiredString(body.id, "Category is required") });
  const db = c.env.DB;

  const found = await db
    .prepare(
      `SELECT k.name, k.icon, k.group_id, g.type FROM app_transaction_category k
       JOIN app_transaction_group g ON g.household_id = k.household_id AND g.id = k.group_id
       WHERE k.household_id = ? AND k.id = ? AND k.is_active = 1`,
    )
    .bind(hid, body.id)
    .first<{ name: string; icon: string; group_id: string; type: Row["type"] }>();
  if (!found) throw notFound("Category not found");

  const groupId = sent(body.group_id) ? body.group_id : found.group_id;
  if (groupId !== found.group_id) {
    const group = await db
      .prepare("SELECT type FROM app_transaction_group WHERE household_id = ? AND id = ? AND is_active = 1")
      .bind(hid, groupId)
      .first<{ type: Row["type"] }>();
    if (!group) throw notFound("Group not found");
    if (group.type !== found.type) throw conflict("category_type_fixed", "A category can only move to a group of the same type");
  }

  const name = sent(body.name) ? nameOf(body.name) : found.name;
  const icon = sent(body.icon) ? nameOf(body.icon) : found.icon;
  failOnFields({ name: !sent(body.name) ? null : nameCheck(name), icon: !sent(body.icon) ? null : iconCheck(icon) });
  if (sent(body.name)) {
    const taken = await db
      .prepare("SELECT 1 FROM app_transaction_category WHERE household_id = ? AND is_active = 1 AND name = ? COLLATE NOCASE AND id <> ?")
      .bind(hid, name, body.id)
      .first();
    if (taken) throw conflict("category_name_taken", "Category name already used");
  }

  const stmt = db
    .prepare("UPDATE app_transaction_category SET name = ?, icon = ?, group_id = ?, updated_at = ?, updated_by = ? WHERE household_id = ? AND id = ?")
    .bind(name, icon, groupId, c.get("deps").now(), uid, hid, body.id);
  await runBatch(db, [stmt], mapDbError);
  return c.json({});
});

// ------------------------------------------------------------------ /group-delete
// Inactivates the group. Its categories must be moved or deleted first (a trigger also holds this).
category.post("/group-delete", requireAuth, async (c) => {
  const body = await readBody(c);
  const { uid, hid } = c.get("auth");
  if (!hid) throw forbidden("Please complete first login first");
  failOnFields({ id: requiredString(body.id, "Group is required") });
  const db = c.env.DB;

  const found = await db
    .prepare("SELECT 1 FROM app_transaction_group WHERE household_id = ? AND id = ? AND is_active = 1")
    .bind(hid, body.id)
    .first();
  if (!found) throw notFound("Group not found");
  const used = await db
    .prepare("SELECT 1 FROM app_transaction_category WHERE household_id = ? AND group_id = ? AND is_active = 1")
    .bind(hid, body.id)
    .first();
  if (used) throw conflict("group_in_use", "Move or delete its categories first");
  const budget = await db
    .prepare("SELECT 1 FROM app_budget WHERE household_id = ? AND group_id = ? AND is_active = 1")
    .bind(hid, body.id)
    .first();
  if (budget) throw conflict("group_has_budget", "This group has a budget, delete the budget first");

  const stmt = db
    .prepare("UPDATE app_transaction_group SET is_active = 0, updated_at = ?, updated_by = ? WHERE household_id = ? AND id = ?")
    .bind(c.get("deps").now(), uid, hid, body.id);
  await runBatch(db, [stmt], mapDbError);
  return c.json({});
});

// ------------------------------------------------------------------ /category-delete
// Inactivates the category. Its transactions stay, and the name can be used again.
category.post("/category-delete", requireAuth, async (c) => {
  const body = await readBody(c);
  const { uid, hid } = c.get("auth");
  if (!hid) throw forbidden("Please complete first login first");
  failOnFields({ id: requiredString(body.id, "Category is required") });
  const db = c.env.DB;

  const found = await db
    .prepare("SELECT 1 FROM app_transaction_category WHERE household_id = ? AND id = ? AND is_active = 1")
    .bind(hid, body.id)
    .first();
  if (!found) throw notFound("Category not found");
  const used = await db
    .prepare(`SELECT 1 WHERE ${CATEGORY_USED("?1", "?2")}`)
    .bind(hid, body.id)
    .first();
  if (used) throw conflict("category_in_use", "This category is used by a budget, a recurring bill or a loan, change them first");

  const stmt = db
    .prepare("UPDATE app_transaction_category SET is_active = 0, updated_at = ?, updated_by = ? WHERE household_id = ? AND id = ?")
    .bind(c.get("deps").now(), uid, hid, body.id);
  await runBatch(db, [stmt], mapDbError);
  return c.json({});
});
