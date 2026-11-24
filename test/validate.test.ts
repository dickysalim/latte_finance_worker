import { describe, expect, it } from "vitest";
import { cleanName, emailError, MSG, nameError, passwordError, usernameError } from "../src/lib/validate";

describe("email rule", () => {
  it.each(["alice@example.com", "a.b+tag@mail.example.co.id", "a_b-c%d@sub-domain.example.org"])("accepts %s", (v) => {
    expect(emailError(v)).toBeNull();
  });
  it.each([
    "", "no-at", "a@b", "a@b.c", "@example.com", "a@@example.com", "a b@example.com", ".a@example.com", "a.@example.com",
    "a..b@example.com", "a@-example.com", "a@example-.com", "a@example..com", "a@example.c0m", "a@example.com.", "a@exa_mple.com",
    `${"a".repeat(65)}@example.com`, `a@${"b".repeat(64)}.com`, `a@${"b".repeat(250)}.com`,
  ])("rejects %j", (v) => {
    expect(emailError(v)).toBe(MSG.email);
  });
  it("rejects a value that is not a string", () => {
    expect(emailError(null)).toBe(MSG.email);
  });
});

describe("username rule", () => {
  it.each(["abc", "alice", "alice.smith", "alice_smith", "a1.b2_c3", "a".repeat(20)])("accepts %s", (v) => {
    expect(usernameError(v)).toBeNull();
  });
  it.each(["", "ab", "a".repeat(21), "Alice", "al ice", "al@ice", "al-ice", ".alice", "alice.", "_alice", "alice_", "al..ice", "al._ice", "al__ice", "alice!"])(
    "rejects %j",
    (v) => {
      expect(usernameError(v)).toBe(MSG.username);
    },
  );
});

describe("name rule", () => {
  it("cleans to lowercase with single spaces", () => {
    expect(cleanName("  Anne   Marie\tde Vries ")).toBe("anne marie de vries");
  });
  it.each(["al", "alice smith", "anne marie de vries", "josé garcía", "a".repeat(50)])("accepts %s", (v) => {
    expect(nameError(v)).toBeNull();
  });
  it.each(["", "a", "a".repeat(51), "alice1", "al!ce", "anne-marie", "o'neil", "alice  smith", " alice", "alice ", "12"])("rejects %j", (v) => {
    expect(nameError(v)).toBe(MSG.name);
  });
});

describe("password rule", () => {
  it("accepts 8 to 64 characters with lower, upper and a number", () => {
    expect(passwordError("Sturdy-Pass-123")).toBeNull();
    expect(passwordError("Abcdefg1")).toBeNull();
    expect(passwordError("A1" + "b".repeat(62))).toBeNull();
  });
  it.each(["", "Abcde1", "abcdefg1", "ABCDEFG1", "Abcdefgh", "A1" + "b".repeat(63)])("rejects the shape of %j", (v) => {
    expect(passwordError(v)).toBe(MSG.password);
  });
  it("rejects a value that is not a string", () => {
    expect(passwordError(12345678)).toBe(MSG.password);
  });
  it("rejects common passwords whatever the case", () => {
    expect(passwordError("Password123")).toBe(MSG.passwordCommon);
    expect(passwordError("Qwerty123")).toBe(MSG.passwordCommon);
  });
  it("rejects a password that contains the username", () => {
    expect(passwordError("Alice-Rocks-1", "alice")).toBe(MSG.passwordHasUsername);
    expect(passwordError("Alice-Rocks-1", "bob")).toBeNull();
    expect(passwordError("Alice-Rocks-1", null)).toBeNull();
  });
});
