import { Hono } from "hono";
import { limit, type AppEnv } from "../lib/http";
import { readBody } from "../lib/body";
import { conflict, forbidden, invalid, notFound, tooLarge } from "../lib/errors";
import { scope } from "../lib/ledger";
import { failOnFields } from "../lib/validate";
import { newId } from "../lib/crypto";
import { requireAuth } from "../lib/auth";
import { addReceipt, addTransaction, addTransfer } from "./transaction";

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

  return c.json(await c.get("deps").askSolms({ householdId: hid, userId: uid, userName: who.name, timezone: who.timezone, message, imageId }));
});

// ------------------------------------------------------------------ /solms-confirm
// The Confirm button on a proposal card. Only the person Solms proposed it to can press it.
const ADD = { transaction: addTransaction, transfer: addTransfer, receipt: addReceipt };
/** When the proposal came without its own words. */
const SAVED = "Done, it's saved in your Transactions.";

solms.post("/solms-confirm", requireAuth, async (c) => {
  const body = await readBody(c);
  const { db, hid, uid } = scope(c);
  const found = await db
    .prepare("SELECT id, kind, payload, status FROM agent_proposal WHERE id = ? AND household_id = ? AND user_id = ?")
    .bind(typeof body.id === "string" ? body.id : "", hid, uid)
    .first<{ id: string; kind: keyof typeof ADD; payload: string; status: string }>();
  if (!found) throw notFound("Proposal not found");
  if (found.status !== "pending") throw conflict("proposal_closed", "This proposal can no longer be confirmed");
  c.set("viaSolms", true);
  // Decided in the same batch as the money: a second press is refused by the database and saves nothing.
  const decide = db.prepare("UPDATE agent_proposal SET status = 'confirmed', decided_at = unixepoch() WHERE id = ?").bind(found.id);
  const { done_message, ...payload } = JSON.parse(found.payload) as Record<string, unknown>;
  const reply = typeof done_message === "string" && done_message ? done_message : SAVED;
  // Solms' answer joins the chat he is in, so the history and his own memory have it.
  const say = db
    .prepare(
      `INSERT INTO agent_short_term_memory (household_id, user_id, session_id, part_id, role, content)
       SELECT household_id, user_id, session_id, part_id, 'assistant', ? FROM agent_short_term_memory
        WHERE household_id = ? AND user_id = ? ORDER BY id DESC LIMIT 1`,
    )
    .bind(reply, hid, uid);
  const saved = await ADD[found.kind](c, payload, [decide, say]);
  return c.json({ ...(await saved.json<object>()), reply }, 201);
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
  const page = results.slice(0, HISTORY_PAGE).reverse();
  // The cards under those replies, with what became of them.
  const cards = await db
    .prepare("SELECT id, message_id, status, card FROM agent_proposal WHERE household_id = ? AND user_id = ? AND message_id BETWEEN ? AND ? ORDER BY rowid")
    .bind(hid, uid, page[0]?.id ?? 0, page.at(-1)?.id ?? 0)
    .all<{ id: string; message_id: number; status: string; card: string }>();
  const messages = page.map((m) => {
    const proposals = cards.results.filter((p) => p.message_id === m.id).map((p) => ({ ...JSON.parse(p.card), id: p.id, status: p.status }));
    return { id: m.id, from: m.role === "user" ? "me" : "solms", text: m.content, ...(proposals.length > 0 ? { proposals } : {}) };
  });
  return c.json({ messages, more: results.length > HISTORY_PAGE });
});
