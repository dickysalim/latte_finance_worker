import { Hono } from "hono";
import type { AppEnv } from "../lib/http";
import { readBody } from "../lib/body";
import { conflict, forbidden, invalid, mapDbError } from "../lib/errors";
import { newId } from "../lib/crypto";
import { DAY, getUserById, runBatch } from "../lib/accounts";
import { failOnFields, requiredString } from "../lib/validate";
import { issueAccessToken, requireAuth } from "../lib/auth";
import { STARTER_GROUPS } from "../lib/starter";

export const household = new Hono<AppEnv>();

const DEFAULT_TIMEZONE = "Asia/Jakarta";

type InviteRow = { invite_id: string; household_id: string; invited_by_name: string; created_at: number };

const invitesFor = (db: D1Database, email: string, currentHousehold: string | null, now: number) =>
  db
    .prepare(
      `SELECT i.id AS invite_id, i.household_id, u.name AS invited_by_name, i.created_at
       FROM tenant_user_invite i JOIN tenant_user u ON u.id = i.invited_by
       WHERE i.email = ? AND i.status = 'open' AND i.created_at + 86400 >= ? AND i.household_id IS NOT ?
       ORDER BY i.created_at DESC, i.id`,
    )
    .bind(email, now, currentHousehold)
    .all<InviteRow>()
    .then((r) => r.results);

// ------------------------------------------------------------------ /invites
household.post("/invites", requireAuth, async (c) => {
  await readBody(c, true);
  const db = c.env.DB;
  const user = (await getUserById(db, c.get("auth").uid))!;
  return c.json({ invites: await invitesFor(db, user.email, user.household_id, c.get("deps").now()) });
});

// ------------------------------------------------------------------ /accept-invite
household.post("/accept-invite", requireAuth, async (c) => {
  const body = await readBody(c);
  const deps = c.get("deps");
  const db = c.env.DB;
  const { uid, sid } = c.get("auth");
  failOnFields({ invite_id: requiredString(body.invite_id, "invite_id is required") });

  const user = (await getUserById(db, uid))!;
  if (user.username === null) throw conflict("profile_needed", "Please complete your profile first");
  const invite = await db
    .prepare("SELECT id, household_id, created_at FROM tenant_user_invite WHERE id = ? AND email = ? AND status = 'open'")
    .bind(body.invite_id, user.email)
    .first<{ id: string; household_id: string; created_at: number }>();
  if (!invite) throw conflict("invite_invalid", "This invite is not valid");
  const now = deps.now();
  if (now > invite.created_at + DAY) throw conflict("invite_expired", "This invite has expired");
  if (invite.household_id === user.household_id) throw conflict("already_in_household", "You are already in this household");

  const open = "EXISTS (SELECT 1 FROM tenant_user_invite WHERE id = ? AND status = 'open')";
  const results = await runBatch(
    db,
    [
      db
        .prepare(
          `INSERT INTO tenant_household_member (household_id, user_id, created_at)
           SELECT ?, ?, ? WHERE ${open} AND NOT EXISTS (SELECT 1 FROM tenant_household_member WHERE household_id = ? AND user_id = ?)`,
        )
        .bind(invite.household_id, uid, now, invite.id, invite.household_id, uid),
      db
        .prepare(`UPDATE tenant_user SET household_id = ?, updated_at = ? WHERE id = ? AND ${open}`)
        .bind(invite.household_id, now, uid, invite.id),
      db
        .prepare("UPDATE tenant_user_invite SET status = 'accepted', updated_at = ? WHERE id = ? AND status = 'open'")
        .bind(now, invite.id),
    ],
    mapDbError,
  );
  const readBack = (await getUserById(db, uid))!;
  if (results[2]!.meta.changes !== 1 || readBack.household_id !== invite.household_id) {
    throw conflict("invite_invalid", "This invite is not valid");
  }
  return c.json({ access_token: await issueAccessToken(c, { uid, hid: invite.household_id, sid }), household_id: invite.household_id });
});

// ------------------------------------------------------------------ /me
household.post("/me", requireAuth, async (c) => {
  await readBody(c, true);
  const db = c.env.DB;
  const user = (await getUserById(db, c.get("auth").uid))!;
  const logins = await db
    .prepare("SELECT provider FROM tenant_user_login WHERE user_id = ?")
    .bind(user.id)
    .all<{ provider: string }>()
    .then((r) => r.results.map((l) => l.provider));
  const ownerRow =
    user.household_id === null
      ? null
      : await db
          .prepare("SELECT h.owner_id, h.name, u.name AS owner_name FROM tenant_household h LEFT JOIN tenant_user u ON u.id = h.owner_id WHERE h.id = ?")
          .bind(user.household_id)
          .first<{ owner_id: string | null; name: string | null; owner_name: string | null }>();
  const owner = ownerRow?.owner_id ?? null;
  return c.json({
    id: user.id,
    email: user.email,
    username: user.username,
    name: user.name,
    gender: user.gender,
    date_of_birth: user.date_of_birth,
    date_of_birth_declined: user.date_of_birth_declined === 1,
    household_id: user.household_id,
    home_household_id: user.home_household_id,
    household_name: ownerRow?.name ?? null,
    household_owner_name: ownerRow?.owner_name ?? null,
    is_owner: owner === user.id,
    profile_needed: user.username === null,
    can_leave: user.household_id !== null && user.household_id !== user.home_household_id && owner !== user.id,
    has_password: logins.includes("password"),
    has_google: logins.includes("google"),
  });
});

// ------------------------------------------------------------------ /household-update
household.post("/household-update", requireAuth, async (c) => {
  const body = await readBody(c);
  const { uid, hid } = c.get("auth");
  if (!hid) throw forbidden("Please complete first login first");
  const name = typeof body.name === "string" ? body.name.trim().replace(/\s+/g, " ") : null;
  failOnFields({ name: name !== null && name.length <= 40 ? null : "Household name is 40 characters at most" });
  const result = await c.env.DB.prepare(
    `UPDATE tenant_household SET name = ?, updated_at = ?
     WHERE id = ? AND owner_id = ? AND EXISTS (SELECT 1 FROM tenant_user WHERE id = ? AND household_id = ?)`,
  )
    .bind(name || null, c.get("deps").now(), hid, uid, uid, hid)
    .run();
  if (result.meta.changes !== 1) throw forbidden("Only the owner can rename the household");
  return c.json({});
});
