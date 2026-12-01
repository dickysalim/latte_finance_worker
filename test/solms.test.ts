import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { depsFor, type SolmsTurn } from "../src/lib/deps";
import { makeHarness } from "./flow";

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
