import { Hono } from "hono";
import type { AppEnv } from "../lib/http";
import { readBody } from "../lib/body";
import { forbidden } from "../lib/errors";
import { requireAuth } from "../lib/auth";

export const category = new Hono<AppEnv>();

type Row = { group_id: string; group_name: string; type: "expense" | "income"; icon: string; id: string | null; name: string | null; is_active: number | null };

// ------------------------------------------------------------------ /category-list
category.post("/category-list", requireAuth, async (c) => {
  const body = await readBody(c, true);
  const hid = c.get("auth").hid;
  if (!hid) throw forbidden("Please complete first login first");
  const rows = await c.env.DB.prepare(
    `SELECT g.id AS group_id, g.name AS group_name, g.type, g.icon, k.id, k.name, k.is_active
     FROM app_transaction_group g
     LEFT JOIN app_transaction_category k ON k.household_id = g.household_id AND k.group_id = g.id AND (k.is_active = 1 OR ?)
     WHERE g.household_id = ? AND g.is_active = 1
     ORDER BY g.type, g.name COLLATE NOCASE, g.id, k.name COLLATE NOCASE, k.id`,
  )
    .bind(body.include_deleted === true ? 1 : 0, hid)
    .all<Row>();

  const groups: { id: string; name: string; type: Row["type"]; icon: string; categories: { id: string; name: string; is_active: boolean }[] }[] = [];
  for (const r of rows.results) {
    let group = groups[groups.length - 1];
    if (group?.id !== r.group_id) groups.push((group = { id: r.group_id, name: r.group_name, type: r.type, icon: r.icon, categories: [] }));
    if (r.id !== null) group.categories.push({ id: r.id, name: r.name!, is_active: r.is_active === 1 });
  }
  return c.json({ groups });
});
