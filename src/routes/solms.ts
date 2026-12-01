import { Hono } from "hono";
import { limit, type AppEnv } from "../lib/http";
import { readBody } from "../lib/body";
import { forbidden, invalid } from "../lib/errors";
import { requireAuth } from "../lib/auth";

export const solms = new Hono<AppEnv>();

const MAX_MESSAGE = 2000;

// ------------------------------------------------------------------ /solms-chat
// The route the app uses. Routes the agent itself calls will live apart, under agent/.
solms.post("/solms-chat", requireAuth, async (c) => {
  const body = await readBody(c);
  const { uid, hid } = c.get("auth");
  if (!hid) throw forbidden("Please complete first login first");
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message || message.length > MAX_MESSAGE) throw invalid({ message: `Write 1 to ${MAX_MESSAGE} characters` });
  await limit(c, `solms:${uid}`, 20);

  // The token can outlive a membership: check the person is in this household now.
  const who = await c.env.DB.prepare(
    "SELECT u.name, s.timezone FROM tenant_user u JOIN app_household_setting s ON s.household_id = u.household_id WHERE u.id = ? AND u.household_id = ? AND u.is_active = 1",
  )
    .bind(uid, hid)
    .first<{ name: string; timezone: string }>();
  if (!who) throw forbidden();

  const reply = await c.get("deps").askSolms({ householdId: hid, userId: uid, userName: who.name, timezone: who.timezone, message });
  return c.json({ reply });
});
