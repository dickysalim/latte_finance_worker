import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { depsFor, type SolmsTurn } from "../src/lib/deps";
import { makeHarness } from "./flow";
import { run } from "./helpers";

describe("/solms-chat", () => {
  it("sends the logged-in person's turn to the agent and returns the reply", async () => {
    const { deps, api, newHouseholdUser } = makeHarness();
    const seen: SolmsTurn[] = [];
    deps.askSolms = async (turn) => {
      seen.push(turn);
      return "Hello";
    };
    const u = await newHouseholdUser("alice@example.com", "alice");
    const res = await api("/solms-chat", { message: "  hi  ", householdId: "someone-else" }, { token: u.access });
    expect([res.status, res.json]).toEqual([200, { reply: "Hello" }]);
    expect(seen).toEqual([{ householdId: u.household, userId: u.id, userName: "alice test", timezone: "Asia/Jakarta", message: "hi" }]);
  });

  it("needs a login and a message", async () => {
    const { api, newHouseholdUser } = makeHarness();
    expect((await api("/solms-chat", { message: "hi" })).status).toBe(401);
    const u = await newHouseholdUser("bob@example.com", "bobby");
    expect((await api("/solms-chat", { message: " " }, { token: u.access })).status).toBe(422);
    expect((await api("/solms-chat", { message: "x".repeat(2001) }, { token: u.access })).status).toBe(422);
  });

  it("answers 502 when the agent fails", async () => {
    expect(await depsFor(env).askSolms({ householdId: "h", userId: "u", userName: "a", timezone: "UTC", message: "hi" })).toBe("stand-in");
    const down = depsFor({ ...env, AGENT: { fetch: async () => new Response("{}", { status: 502 }) } } as any);
    await expect(down.askSolms({ householdId: "h", userId: "u", userName: "a", timezone: "UTC", message: "hi" })).rejects.toMatchObject({ status: 502, code: "solms_unavailable" });
  });
});

describe("/solms-history", () => {
  it("pages back through the person's own last 50 messages, without tool rows", async () => {
    const { api, newHouseholdUser } = makeHarness();
    const u = await newHouseholdUser("hist@example.com", "history");
    const other = await newHouseholdUser("hist2@example.com", "history2");
    const add = (who: typeof u, role: string, content: string, toolCalls: string | null = null, callId: string | null = null) =>
      run(
        "INSERT INTO agent_short_term_memory (household_id, user_id, session_id, part_id, role, content, tool_calls, tool_call_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        who.household, who.id, crypto.randomUUID(), crypto.randomUUID(), role, content, toolCalls, callId,
      );
    for (let i = 1; i <= 60; i++) await add(u, i % 2 ? "user" : "assistant", `m${i}`);
    await add(u, "assistant", "looking", "[]");
    await add(u, "tool", "result", null, "c1");
    await add(u, "summary", "short");
    await add(other, "user", "not yours");

    const page = async (before?: number) => (await api("/solms-history", before ? { before } : {}, { token: u.access })).json;
    const first = await page();
    expect([first.messages.length, first.messages[0].text, first.messages.at(-1).text, first.messages.at(-1).from, first.more]).toEqual([20, "m41", "m60", "solms", true]);
    const second = await page(first.messages[0].id);
    const third = await page(second.messages[0].id);
    expect([third.messages.length, third.messages[0].text, third.more]).toEqual([10, "m11", false]);
    expect((await api("/solms-history", {})).status).toBe(401);
  });
});

describe("/solms-image", () => {
  it("keeps a JPEG for its sender only, and its id goes with the chat", async () => {
    const { deps, app, api, newHouseholdUser } = makeHarness();
    const seen: SolmsTurn[] = [];
    deps.askSolms = async (turn) => {
      seen.push(turn);
      return "Read";
    };
    const a = await newHouseholdUser("img@example.com", "imga");
    const b = await newHouseholdUser("img2@example.com", "imgb");
    const upload = (token: string, bytes: number[]) =>
      app.request("/solms-image", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "image/jpeg" }, body: new Uint8Array(bytes) }, env);
    expect((await upload(a.access, [1, 2, 3])).status).toBe(422);
    const res = await upload(a.access, [0xff, 0xd8, 0xff, 0xe0]);
    expect(res.status).toBe(201);
    const { image_id } = (await res.json()) as { image_id: string };
    expect((await api("/solms-chat", { message: "", image_id }, { token: b.access })).status).toBe(404);
    expect((await api("/solms-chat", { image_id }, { token: a.access })).status).toBe(200);
    expect(seen.at(-1)).toMatchObject({ message: "", imageId: image_id });
  });
});
