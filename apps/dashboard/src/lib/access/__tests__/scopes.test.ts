import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { checkGrant, parseScopes, PROCEDURE_SCOPES, requiredScopes, scopeMode, tierOf, tierOfInput } from "../scopes";
import { googleIdentityOk } from "../google";

describe("tiers", () => {
  it("maps cluster names and tier words", () => {
    expect(tierOf("EKS-Moly-Prod")).toBe("production");
    expect(tierOf("EKS-Moly-staging")).toBe("staging");
    expect(tierOf("EKS-Twizz-NonProd")).toBe("nonprod");
    expect(tierOf("prod")).toBe("production");
    expect(tierOf("preview")).toBe("nonprod");
    expect(tierOf("something")).toBeNull();
  });
  it("reads the tier from cluster / clusterName / tier / env, failing closed to production", () => {
    expect(tierOfInput({ cluster: "EKS-Moly-staging" })).toBe("staging");
    expect(tierOfInput({ clusterName: "EKS-Moly-Prod" })).toBe("production");
    expect(tierOfInput({ tier: "production" })).toBe("production");
    expect(tierOfInput({ env: "prod" })).toBe("production");
    expect(tierOfInput({ cluster: "unknown-cluster" })).toBe("production");
    expect(tierOfInput({})).toBe("nonprod");
    expect(tierOfInput(undefined)).toBe("nonprod");
  });
});

describe("requiredScopes", () => {
  it("production logs need read:production; staging logs need read:staging", () => {
    expect(requiredScopes("clusters.logs", { cluster: "EKS-Moly-Prod" })).toEqual(["read:production"]);
    expect(requiredScopes("logs.getPodLogs", { clusterName: "EKS-Moly-staging" })).toEqual(["read:staging"]);
  });
  it("raw prod archive needs read:production AND env:any (env:any alone is not enough)", () => {
    expect(requiredScopes("clusters.archiveSearch", { env: "prod" })).toEqual(["read:production", "env:any"]);
  });
  it("live capacity needs the tier's capacity scope", () => {
    expect(requiredScopes("actions.applyLiveCapacity", { tier: "production" })).toEqual(["env:any", "capacity:production"]);
    expect(requiredScopes("actions.applyLiveCapacity", { tier: "staging" })).toEqual(["env:any", "capacity:staging"]);
    expect(requiredScopes("actions.setProdAtlasTier", {})).toEqual(["env:any", "capacity:production"]);
  });
  it("an unknown path has no entry (fails closed in enforce)", () => {
    expect(requiredScopes("nope.nothing", {})).toBeNull();
  });
});

describe("every tRPC procedure declares its scope", () => {
  const dir = path.resolve(__dirname, "../../../server/routers");
  const files = readdirSync(dir).filter((f) => f.endsWith(".ts") && f !== "_app.ts");
  const app = readFileSync(path.join(dir, "_app.ts"), "utf8");
  // router key in _app.ts → file
  const mounts = [...app.matchAll(/^\s+(\w+):\s*(\w+)Router,/gm)].map((m) => ({ key: m[1], router: m[2] }));
  const paths: string[] = [];
  for (const f of files) {
    const src = readFileSync(path.join(dir, f), "utf8");
    const exported = src.match(/export const (\w+)Router = router\(/)?.[1];
    const mount = mounts.find((m) => m.router === exported);
    if (!mount) continue;
    for (const m of src.matchAll(/^\s+(\w+):\s*(\w+Procedure)\b/gm)) paths.push(`${mount.key}.${m[1]}`);
  }
  it("finds the routers", () => {
    expect(paths.length).toBeGreaterThan(60);
  });
  it("has an entry for each procedure", () => {
    expect(paths.filter((p) => !(p in PROCEDURE_SCOPES))).toEqual([]);
  });
  it("has no stale entries", () => {
    expect(Object.keys(PROCEDURE_SCOPES).filter((p) => !paths.includes(p))).toEqual([]);
  });
  it("no router uses publicProcedure", () => {
    for (const f of files) expect(readFileSync(path.join(dir, f), "utf8")).not.toMatch(/:\s*publicProcedure\b/);
  });
});

describe("grant rules", () => {
  const admin = { id: "a", scopes: ["admin", "read:nonprod", "env:own", "env:any", "read:production"] };
  const target = { id: "t", scopes: ["read:nonprod"] };
  it("an admin may grant a scope they hold", () => {
    expect(checkGrant(admin, target, parseScopes(["read:nonprod", "env:own"]))).toEqual({ ok: true });
  });
  it("nobody changes their own row", () => {
    expect(checkGrant(admin, { id: "a", scopes: admin.scopes }, parseScopes(["admin"])).ok).toBe(false);
  });
  it("no granting a scope you do not hold", () => {
    expect(checkGrant(admin, target, parseScopes(["read:nonprod", "capacity:staging"])).ok).toBe(false);
  });
  it("production scopes are refused until Phase 3, even for an admin holding them", () => {
    expect(checkGrant(admin, target, parseScopes(["read:nonprod", "read:production"])).ok).toBe(false);
    expect(checkGrant(admin, { id: "t", scopes: ["read:production"] }, parseScopes([])).ok).toBe(false);
  });
  it("only admins grant", () => {
    expect(checkGrant({ id: "x", scopes: ["env:any"] }, target, parseScopes([])).ok).toBe(false);
  });
  it("parseScopes drops unknown words", () => {
    expect(parseScopes(["admin", "root", "env:own", "env:own"])).toEqual(["env:own", "admin"]);
  });
});

describe("mode and Google identity", () => {
  it("only the word enforce enforces", () => {
    expect(scopeMode("enforce")).toBe("enforce");
    expect(scopeMode("ENFORCE ")).toBe("enforce");
    expect(scopeMode(undefined)).toBe("log");
    expect(scopeMode("yes")).toBe("log");
  });
  it("accepts only verified twizz.com Workspace accounts", () => {
    expect(googleIdentityOk({ email: "Igor@twizz.com", email_verified: true, hd: "twizz.com" }, "twizz.com")).toBe("igor@twizz.com");
    expect(googleIdentityOk({ email: "igor@twizz.com", email_verified: false, hd: "twizz.com" }, "twizz.com")).toBeNull();
    expect(googleIdentityOk({ email: "igor@twizz.com", email_verified: true }, "twizz.com")).toBeNull();
    expect(googleIdentityOk({ email: "igor@gmail.com", email_verified: true, hd: "twizz.com" }, "twizz.com")).toBeNull();
    expect(googleIdentityOk({ email: "x@evil.com", email_verified: true, hd: "evil.com" }, "twizz.com")).toBeNull();
  });
});
