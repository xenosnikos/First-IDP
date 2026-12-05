// Pure: which Google profiles Nebula accepts (docs/NEBULA-SSO-PLAN.md §2). No Next, no Prisma.

/** A Google profile Nebula accepts: verified address in the twizz.com Workspace (the `hd`
 *  claim, not just the address suffix). Pure, unit-tested. */
export function googleIdentityOk(profile: { email?: unknown; email_verified?: unknown; hd?: unknown } | undefined, domain = process.env.NEBULA_GOOGLE_DOMAIN || "twizz.com"): string | null {
  const email = typeof profile?.email === "string" ? profile.email.trim().toLowerCase() : "";
  const d = domain.toLowerCase();
  if (!email || profile?.email_verified !== true || String(profile?.hd ?? "").toLowerCase() !== d || !email.endsWith(`@${d}`)) return null;
  return email;
}

