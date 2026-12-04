-- Nebula SSO Phase 1 (docs/NEBULA-SSO-PLAN.md §3): people keyed by their twizz.com Google
-- account, with per-person scopes. Additive and safe on existing rows: githubLogin becomes
-- optional, the new columns are nullable or defaulted, and the seed fills googleEmail.
ALTER TABLE "User" ALTER COLUMN "githubLogin" DROP NOT NULL;
ALTER TABLE "User" ADD COLUMN "googleEmail" TEXT;
ALTER TABLE "User" ADD COLUMN "scopes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "User" ADD COLUMN "disabled" BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX "User_googleEmail_key" ON "User"("googleEmail");
