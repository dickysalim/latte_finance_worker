import { Hono } from "hono";
import { limit, type AppEnv } from "../lib/http";
import { readBody } from "../lib/body";
import { forbidden, invalid, notFound, tooLarge } from "../lib/errors";
import { scope } from "../lib/ledger";
import { failOnFields } from "../lib/validate";
import { newId } from "../lib/crypto";
import { requireAuth } from "../lib/auth";

export const solms = new Hono<AppEnv>();

const MAX_MESSAGE = 2000;
/** The app shrinks a photo before sending, far below this. */
const MAX_IMAGE = 2 * 1024 * 1024;
/** How far back the chat shows, and how much of it one call returns. */
const HISTORY_MAX = 50;
const HISTORY_PAGE = 20;

// ------------------------------------------------------------------ /solms-chat
// The route the app uses. Routes the agent itself calls will live apart, under agent/.
solms.post("/solms-chat", requireAuth, async (c) => {
  const body = await readBody(c);
  const { uid, hid } = c.get("auth");
  if (!hid) throw forbidden("Please complete first login first");
  const message = typeof body.message === "string" ? body.message.trim() : "";
  const imageId = typeof body.image_id === "string" ? body.image_id : undefined;
  // A photo needs no words with it.
  if ((!message && !imageId) || message.length > MAX_MESSAGE) throw invalid({ message: `Write 1 to ${MAX_MESSAGE} characters` });
  if (imageId && !(await c.env.PHOTOS.head(`${hid}/${uid}/${imageId}`))) throw notFound("Photo not found");
  await limit(c, `solms:${uid}`, 20);

  // The token can outlive a membership: check the person is in this household now.
  const who = await c.env.DB.prepare(
    "SELECT u.name, s.timezone FROM tenant_user u JOIN app_household_setting s ON s.household_id = u.household_id WHERE u.id = ? AND u.household_id = ? AND u.is_active = 1",
  )
    .bind(uid, hid)
    .first<{ name: string; timezone: string }>();
  if (!who) throw forbidden();

  const reply = await c.get("deps").askSolms({ householdId: hid, userId: uid, userName: who.name, timezone: who.timezone, message, imageId });
  return c.json({ reply });
});

// ------------------------------------------------------------------ /solms-image
// A photo as the raw request body, so no time is spent decoding it. Its id then goes with /solms-chat.
solms.post("/solms-image", requireAuth, async (c) => {
  const { uid, hid } = scope(c);
  await limit(c, `solms-image:${uid}`, 5);
  if (Number(c.req.header("content-length") ?? 0) > MAX_IMAGE) throw tooLarge();
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (bytes.length > MAX_IMAGE) throw tooLarge();
  // JPEG by its first bytes, whatever the header says.
  if (!(bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) throw invalid({ image: "Send a JPEG photo" });
  const member = await c.env.DB.prepare("SELECT 1 FROM tenant_user WHERE id = ? AND household_id = ? AND is_active = 1").bind(uid, hid).first();
  if (!member) throw forbidden();
  const id = newId();
  await c.env.PHOTOS.put(`${hid}/${uid}/${id}`, bytes, { httpMetadata: { contentType: "image/jpeg" } });
  return c.json({ image_id: id }, 201);
});

// ------------------------------------------------------------------ /solms-history
// The person's own chat: what they wrote and what Solms answered, not its tool calls or summaries.
// `before` is the id of the oldest message already shown.
solms.post("/solms-history", requireAuth, async (c) => {
  const body = await readBody(c, true);
  const { db, hid, uid } = scope(c);
  const before = body.before ?? Number.MAX_SAFE_INTEGER;
  failOnFields({ before: Number.isSafeInteger(before) ? null : "Not valid" });
  const { results } = await db
    .prepare(
      `SELECT id, role, content FROM (
         SELECT id, role, content FROM agent_short_term_memory
          WHERE household_id = ? AND user_id = ? AND (role = 'user' OR (role = 'assistant' AND tool_calls IS NULL AND content <> ''))
          ORDER BY id DESC LIMIT ?
       ) WHERE id < ? ORDER BY id DESC LIMIT ?`,
    )
    .bind(hid, uid, HISTORY_MAX, before, HISTORY_PAGE + 1)
    .all<{ id: number; role: "user" | "assistant"; content: string }>();
  const messages = results
    .slice(0, HISTORY_PAGE)
    .reverse()
    .map((m) => ({ id: m.id, from: m.role === "user" ? "me" : "solms", text: m.content }));
  return c.json({ messages, more: results.length > HISTORY_PAGE });
});
