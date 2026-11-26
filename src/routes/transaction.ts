import { Hono } from "hono";
import type { AppEnv } from "../lib/http";
import { readBody } from "../lib/body";
import { conflict, forbidden, mapDbError, notFound } from "../lib/errors";
import { requireAuth } from "../lib/auth";
import { newId } from "../lib/crypto";
import { runBatch } from "../lib/accounts";
import { failOnFields, isMoney } from "../lib/validate";

export const transaction = new Hono<AppEnv>();

const isRealDate = (v: unknown): v is string => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
};

// ------------------------------------------------------------------ /adjust-create
// Fixes a balance: adjust_up adds the amount, adjust_down subtracts it.
transaction.post("/adjust-create", requireAuth, async (c) => {
  const body = await readBody(c);
  const { uid, hid } = c.get("auth");
  if (!hid) throw forbidden("Please complete first login first");
  const db = c.env.DB;
  const now = c.get("deps").now();

  // Name and description are optional; what is left empty gets a default.
  const text = (v: unknown) => (v === undefined || v === null ? "" : typeof v === "string" ? v.trim() : null);
  const name = text(body.name);
  const description = text(body.description);
  const excluded = body.exclude_from_pnl ?? false;
  const category = body.category_id ?? null;
  failOnFields({
    date: isRealDate(body.date) ? null : "Date must be YYYY-MM-DD",
    name: name !== null && name.length <= 100 ? null : "Name is at most 100 characters",
    description: description !== null && description.length <= 500 ? null : "Description is at most 500 characters",
    amount: isMoney(body.amount, 0.01) ? null : "Amount must be more than 0, with at most 2 decimals",
    direction: body.direction === "up" || body.direction === "down" ? null : "Direction must be up or down",
    account_id: typeof body.account_id === "string" && body.account_id !== "" ? null : "Account is required",
    exclude_from_pnl: typeof excluded === "boolean" ? null : "Must be true or false",
    category_id: category === null || typeof category === "string" ? null : "Category is not valid",
  });

  const found = await db
    .prepare("SELECT 1 FROM app_financial_account WHERE household_id = ? AND id = ? AND is_active = 1")
    .bind(hid, body.account_id)
    .first();
  if (!found) throw notFound("Account not found");
  if (category !== null) {
    const group = await db
      .prepare(
        `SELECT g.type FROM app_transaction_category c JOIN app_transaction_group g ON g.household_id = c.household_id AND g.id = c.group_id
         WHERE c.household_id = ? AND c.id = ? AND c.is_active = 1`,
      )
      .bind(hid, category)
      .first<{ type: string }>();
    if (!group) throw notFound("Category not found");
    if (group.type !== (body.direction === "up" ? "income" : "expense")) throw conflict("category_type", "Category does not match the type");
  }

  const id = newId();
  await runBatch(
    db,
    [
      db
        .prepare(
          `INSERT INTO app_transaction (id, created_at, created_by, household_id, is_active, updated_at, updated_by, "date", name, description, amount, category_id, account_id,
             created_via_solms, installment_term, transaction_type, transfer_id, ref_type, ref_id, flagged, exclude_from_pnl)
           VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, '-', 'no_ref', '-', 0, ?)`,
        )
        .bind(id, now, uid, hid, now, uid, body.date, name || "Balance adjustment", description || "Manual balance adjustment", body.amount, category, body.account_id, body.direction === "up" ? "adjust_up" : "adjust_down", excluded ? 1 : 0),
    ],
    mapDbError,
  );
  return c.json({ id }, 201);
});
