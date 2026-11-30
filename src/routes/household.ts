import { Hono } from "hono";
import type { AppEnv } from "../lib/http";
import { readBody } from "../lib/body";
import { ApiError, conflict, forbidden, mapDbError, notFound } from "../lib/errors";
import { hashToken, newId } from "../lib/crypto";
import { DAY, getUserById, runBatch } from "../lib/accounts";
import { clean, emailError, failOnFields, requiredString } from "../lib/validate";
import { sendInviteEmail } from "../lib/mail";
import { issueAccessToken, requireAuth } from "../lib/auth";

export const household = new Hono<AppEnv>();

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

const DAILY_INVITES = 20;

/** The signed-in user's current household, read fresh: the token may name one they have left. */
async function currentHousehold(db: D1Database, uid: string, hid: string | null) {
  const found = hid
    ? await db
        .prepare("SELECT h.owner_id FROM tenant_household h JOIN tenant_user u ON u.household_id = h.id WHERE h.id = ? AND u.id = ?")
        .bind(hid, uid)
        .first<{ owner_id: string | null }>()
    : null;
  if (!found) throw forbidden("You are not in this household");
  return { hid: hid!, isOwner: found.owner_id === uid };
}

async function ownedHousehold(db: D1Database, uid: string, hid: string | null, message = "Only the owner can do this") {
  const home = await currentHousehold(db, uid, hid);
  if (!home.isOwner) throw forbidden(message);
  return home.hid;
}

/** Every invite sends an email, so a household gets a daily allowance. */
async function inviteAllowance(db: D1Database, hid: string, now: number) {
  const today = await db
    .prepare("SELECT COUNT(*) AS n FROM tenant_user_invite WHERE household_id = ? AND created_at + 86400 >= ?")
    .bind(hid, now)
    .first<{ n: number }>();
  if (today!.n >= DAILY_INVITES) throw new ApiError(429, "invite_limit", "Too many invites today, try again tomorrow");
}

/** An active user whose current household is this one. */
async function memberOf(db: D1Database, hid: string, userId: unknown) {
  failOnFields({ user_id: requiredString(userId, "user_id is required") });
  const member = await db
    .prepare("SELECT id, home_household_id FROM tenant_user WHERE id = ? AND household_id = ? AND is_active = 1")
    .bind(userId, hid)
    .first<{ id: string; home_household_id: string }>();
  if (!member) throw conflict("not_a_member", "That person is not in your household");
  return member;
}

const stillOwner = "EXISTS (SELECT 1 FROM tenant_household h JOIN tenant_user o ON o.id = h.owner_id WHERE h.id = ? AND o.id = ? AND o.household_id = h.id)";

// ------------------------------------------------------------------ /reject-invite
household.post("/reject-invite", requireAuth, async (c) => {
  const body = await readBody(c);
  const db = c.env.DB;
  failOnFields({ invite_id: requiredString(body.invite_id, "invite_id is required") });
  const user = (await getUserById(db, c.get("auth").uid))!;
  const result = await db
    .prepare("UPDATE tenant_user_invite SET status = 'rejected', updated_at = ? WHERE id = ? AND email = ? AND status = 'open'")
    .bind(c.get("deps").now(), body.invite_id, user.email)
    .run();
  if (result.meta.changes !== 1) throw conflict("invite_invalid", "This invite is not valid");
  return c.json({});
});

// ------------------------------------------------------------------ /leave-household
household.post("/leave-household", requireAuth, async (c) => {
  await readBody(c, true);
  const db = c.env.DB;
  const { uid, sid } = c.get("auth");
  const user = (await getUserById(db, uid))!;
  if (user.household_id === null) throw conflict("no_household", "You are not in a household");
  if (user.household_id === user.home_household_id) throw conflict("own_household", "You cannot leave your own household");
  const result = await db
    .prepare(
      `UPDATE tenant_user SET household_id = home_household_id, updated_at = ?
       WHERE id = ? AND household_id = ? AND NOT EXISTS (SELECT 1 FROM tenant_household WHERE id = ? AND owner_id = ?)`,
    )
    .bind(c.get("deps").now(), uid, user.household_id, user.household_id, uid)
    .run();
  if (result.meta.changes !== 1) throw conflict("owner_cannot_leave", "The owner cannot leave, hand over ownership first");
  const hid = user.home_household_id!;
  return c.json({ access_token: await issueAccessToken(c, { uid, hid, sid }), household_id: hid });
});

// ------------------------------------------------------------------ /invite-create
household.post("/invite-create", requireAuth, async (c) => {
  const body = await readBody(c);
  const deps = c.get("deps");
  const db = c.env.DB;
  const { uid } = c.get("auth");
  const email = clean(body.email);
  failOnFields({ email: emailError(email) });
  const hid = await ownedHousehold(db, uid, c.get("auth").hid, "Only the owner can invite people");
  const now = deps.now();

  await inviteAllowance(db, hid, now);
  if (await db.prepare("SELECT 1 FROM tenant_user WHERE email = ? AND household_id = ?").bind(email, hid).first()) {
    throw conflict("already_member", "This person is already in your household");
  }
  const open = await db
    .prepare("SELECT created_at FROM tenant_user_invite WHERE household_id = ? AND email = ? AND status = 'open'")
    .bind(hid, email)
    .first<{ created_at: number }>();
  const taken = () => conflict("already_invited", "This email is already invited");
  if (open && now <= open.created_at + DAY) throw taken();

  const id = newId();
  const token = deps.randomToken();
  const results = await runBatch(
    db,
    [
      db
        .prepare("UPDATE tenant_user_invite SET status = 'cancelled', updated_at = ? WHERE household_id = ? AND email = ? AND status = 'open' AND created_at + 86400 < ?")
        .bind(now, hid, email, now),
      db
        .prepare(
          `INSERT INTO tenant_user_invite (id, household_id, invited_by, email, token_hash, status, created_at, updated_at)
           SELECT ?, ?, ?, ?, ?, 'open', ?, ? WHERE ${stillOwner}`,
        )
        .bind(id, hid, uid, email, await hashToken(token), now, now, hid, uid),
    ],
    (err) => {
      if (err instanceof Error && err.message.includes("UNIQUE constraint failed")) throw taken();
      return mapDbError(err);
    },
  );
  if (results[1]!.meta.changes !== 1) throw forbidden("Only the owner can invite people");
  return c.json({ id, email_sent: await sendInviteEmail(deps, c.env.APP_URL, email!, token) }, 201);
});

// ------------------------------------------------------------------ /invites-sent
household.post("/invites-sent", requireAuth, async (c) => {
  await readBody(c, true);
  const db = c.env.DB;
  const { hid } = await currentHousehold(db, c.get("auth").uid, c.get("auth").hid);
  const now = c.get("deps").now();
  const found = await db
    .prepare(
      `SELECT i.id AS invite_id, i.email, i.status, i.created_at, u.name AS invited_by_name,
         (i.status = 'open' AND i.created_at + 86400 < ?) AS expired
       FROM tenant_user_invite i JOIN tenant_user u ON u.id = i.invited_by
       WHERE i.household_id = ? ORDER BY i.created_at DESC, i.status = 'open' DESC, i.id`,
    )
    .bind(now, hid)
    .all<Record<string, unknown>>();
  return c.json({ invites: found.results.map((i) => ({ ...i, expired: i.expired === 1 })) });
});

// ------------------------------------------------------------------ /invite-cancel
household.post("/invite-cancel", requireAuth, async (c) => {
  const body = await readBody(c);
  const db = c.env.DB;
  const { uid } = c.get("auth");
  failOnFields({ invite_id: requiredString(body.invite_id, "invite_id is required") });
  const hid = await ownedHousehold(db, uid, c.get("auth").hid, "Only the owner can cancel invites");
  const result = await db
    .prepare(`UPDATE tenant_user_invite SET status = 'cancelled', updated_at = ? WHERE id = ? AND household_id = ? AND status = 'open' AND ${stillOwner}`)
    .bind(c.get("deps").now(), body.invite_id, hid, hid, uid)
    .run();
  if (result.meta.changes !== 1) throw notFound("Invite not found");
  return c.json({});
});

// ------------------------------------------------------------------ /invite-resend
// Only the token's hash is kept, so a resend is a new invite with a new link; the old one is cancelled.
household.post("/invite-resend", requireAuth, async (c) => {
  const body = await readBody(c);
  const deps = c.get("deps");
  const db = c.env.DB;
  const { uid } = c.get("auth");
  failOnFields({ invite_id: requiredString(body.invite_id, "invite_id is required") });
  const hid = await ownedHousehold(db, uid, c.get("auth").hid, "Only the owner can invite people");
  const now = deps.now();
  const old = await db
    .prepare("SELECT email FROM tenant_user_invite WHERE id = ? AND household_id = ? AND status = 'open'")
    .bind(body.invite_id, hid)
    .first<{ email: string }>();
  if (!old) throw notFound("Invite not found");
  await inviteAllowance(db, hid, now);

  const id = newId();
  const token = deps.randomToken();
  const results = await runBatch(
    db,
    [
      db
        .prepare(`UPDATE tenant_user_invite SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'open' AND ${stillOwner}`)
        .bind(now, body.invite_id, hid, uid),
      db
        .prepare(
          `INSERT INTO tenant_user_invite (id, household_id, invited_by, email, token_hash, status, created_at, updated_at)
           SELECT ?, ?, ?, ?, ?, 'open', ?, ? WHERE changes() = 1`,
        )
        .bind(id, hid, uid, old.email, await hashToken(token), now, now),
    ],
    mapDbError,
  );
  if (results[1]!.meta.changes !== 1) throw notFound("Invite not found");
  return c.json({ id, email_sent: await sendInviteEmail(deps, c.env.APP_URL, old.email, token) }, 201);
});

// ------------------------------------------------------------------ /household-members
household.post("/household-members", requireAuth, async (c) => {
  await readBody(c, true);
  const db = c.env.DB;
  const { hid } = await currentHousehold(db, c.get("auth").uid, c.get("auth").hid);
  const found = await db
    .prepare(
      `SELECT u.id AS user_id, u.name, u.username, u.id = h.owner_id AS is_owner, u.home_household_id = h.id AS is_home, m.created_at AS joined_at
       FROM tenant_user u
       JOIN tenant_household h ON h.id = u.household_id
       JOIN tenant_household_member m ON m.household_id = h.id AND m.user_id = u.id
       WHERE u.household_id = ? AND u.is_active = 1 ORDER BY u.name, u.id`,
    )
    .bind(hid)
    .all<Record<string, unknown>>();
  return c.json({ members: found.results.map((m) => ({ ...m, is_owner: m.is_owner === 1, is_home: m.is_home === 1 })) });
});

// ------------------------------------------------------------------ /make-owner
household.post("/make-owner", requireAuth, async (c) => {
  const body = await readBody(c);
  const db = c.env.DB;
  const { uid } = c.get("auth");
  const hid = await ownedHousehold(db, uid, c.get("auth").hid);
  if (body.user_id === uid) throw conflict("already_owner", "You are already the owner");
  const member = await memberOf(db, hid, body.user_id);
  const result = await db
    .prepare(
      `UPDATE tenant_household SET owner_id = ?, updated_at = ?
       WHERE id = ? AND owner_id = ? AND EXISTS (SELECT 1 FROM tenant_user WHERE id = ? AND household_id = ? AND is_active = 1)`,
    )
    .bind(member.id, c.get("deps").now(), hid, uid, member.id, hid)
    .run();
  if (result.meta.changes !== 1) throw conflict("not_a_member", "That person is not in your household");
  return c.json({});
});

// ------------------------------------------------------------------ /remove-member
household.post("/remove-member", requireAuth, async (c) => {
  const body = await readBody(c);
  const db = c.env.DB;
  const { uid } = c.get("auth");
  const hid = await ownedHousehold(db, uid, c.get("auth").hid);
  if (body.user_id === uid) throw conflict("remove_self", "You cannot remove yourself");
  const member = await memberOf(db, hid, body.user_id);
  // A former owner is still in their own household and has nowhere to go back to.
  if (member.home_household_id === hid) throw conflict("own_household", "You cannot remove someone from their own household");
  const result = await db
    .prepare(`UPDATE tenant_user SET household_id = home_household_id, updated_at = ? WHERE id = ? AND household_id = ? AND ${stillOwner}`)
    .bind(c.get("deps").now(), member.id, hid, hid, uid)
    .run();
  if (result.meta.changes !== 1) throw conflict("not_a_member", "That person is not in your household");
  return c.json({});
});
