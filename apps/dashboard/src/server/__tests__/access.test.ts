import { describe, expect, it } from "vitest";
import { decide, type Person } from "../access";

const person = (scopes: Person["scopes"], disabled = false): Person => ({ id: "p", googleEmail: "p@twizz.com", githubLogin: "p", scopes, disabled });

describe("decide", () => {
  it("a disabled person is denied in both modes, whatever the legacy check says", () => {
    expect(decide(person(["admin", "env:any"], true), ["read:nonprod"], true, "log").allowed).toBe(false);
    expect(decide(person(["admin", "env:any"], true), ["read:nonprod"], true, "enforce").allowed).toBe(false);
  });
  it("log mode: the legacy decision stands, a disagreement is reported", () => {
    const d = decide(person(["read:nonprod"]), ["env:any"], true, "log");
    expect(d.allowed).toBe(true);
    expect(d.reason).toMatch(/scopes would deny/);
    const e = decide(person(["env:any"]), ["env:any"], false, "log");
    expect(e.allowed).toBe(false);
    expect(e.reason).toMatch(/scopes would allow/);
  });
  it("log mode: agreement leaves no reason (no audit row)", () => {
    expect(decide(person(["read:nonprod"]), ["read:nonprod"], true, "log")).toEqual({ allowed: true, mode: "log" });
  });
  it("enforce: scopes decide; no person = denied", () => {
    expect(decide(person(["read:nonprod"]), ["read:production"], true, "enforce").allowed).toBe(false);
    expect(decide(person(["read:production"]), ["read:production"], false, "enforce").allowed).toBe(true);
    expect(decide(null, ["read:nonprod"], true, "enforce").allowed).toBe(false);
  });
});
