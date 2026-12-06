import { describe, expect, it } from "vitest";
import { MAX_LINES, secretPath, sliceLines } from "../code";
import { requiredScopes } from "@/lib/access/scopes";

describe("code read access", () => {
  it("refuses secret-shaped paths anywhere in the repo", () => {
    for (const p of [".env", "apps/api/.env.production", "certs/server.pem", "keys/deploy.key", "id_rsa", "config/secrets.yaml", "aws/credentials", "infra/terraform.tfstate", ".npmrc"]) {
      expect(secretPath(p)).toBe(true);
    }
    for (const p of ["src/main.ts", "src/config/secrets.service.ts", "README.md", "src/keys.ts", "env.example.md"]) {
      expect(secretPath(p)).toBe(false);
    }
  });
  it("numbers lines and caps a read", () => {
    const text = Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join("\n");
    const r = sliceLines(text, 10, 12);
    expect(r.text.split("\n")).toEqual(["10  line 10", "11  line 11", "12  line 12"]);
    const all = sliceLines(text);
    expect(all.to - all.from + 1).toBe(MAX_LINES);
    expect(all.total).toBe(1000);
    expect(sliceLines("a\nb", 50).from).toBe(2);
  });
  it("every code procedure needs code:read", () => {
    for (const p of ["code.tree", "code.read", "code.search", "code.deployedCommit"]) expect(requiredScopes(p, {})).toEqual(["code:read"]);
  });
});
