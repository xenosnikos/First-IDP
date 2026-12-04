# ADR-004: Nebula is the central identity and access governance plane

**Date**: 2026-12-04 | **Status**: Accepted (direction). Implemented in phases. The first phase is the Nebula MCP sign-in plus per-person AWS users (`docs/NEBULA-SSO-PLAN.md`); it covers **AWS only**. The NetBird, GitHub, GCP and Atlas provisioners come later, each with its own plan.

## Context

Access at TWIZZ is granted topic by topic, in each system separately:

- the Google Workspace account;
- the NetBird group;
- GitHub org and repo access, and the Nebula allowlists (`ALLOWED_GITHUB_LOGINS`, `NEBULA_OPERATORS`, `NEBULA_MCP_IDENTITIES`);
- per-person AWS IAM users (`/nebula-mcp/`) and older ad-hoc users;
- personal Atlas users (`docs/SECRETS-CONSOLIDATION.md`);
- GCP project roles.

Onboarding or offboarding someone means touching each of these by hand, and nothing records who has what across all of them.

## Decision

1. **One identity.** A person is their twizz.com Google Workspace account (the email). Signing in with it, through NetBird and Nebula, is the only entry point.
2. **Nebula is the source of truth for who may do what.** It holds Person → roles → scopes. Every other system is a *projection* that Nebula provisions, changes and revokes, rather than a place where access is granted by hand:
   - NetBird groups;
   - GitHub: org membership, teams, repo and branch rules;
   - AWS: the person's IAM user and its group memberships, which are the person's roles;
   - GCP: IAM bindings on the person's Google account;
   - databases: per-person Atlas users;
   - Nebula's own tool scopes.
3. **Every person has their own cloud identity**, even where Nebula's service roles could do the work. In AWS this is an IAM user under the path `/nebula/`. Nebula:
   - issues the user's CLI keys and keeps them in its secret store (AWS Secrets Manager under `nebula-users/*`, written only by the provisioner role and read only by the dashboard role, never synced into Kubernetes; decided 2026-12-04);
   - uses those keys to run that person's AWS actions;
   - rotates the keys on a schedule;
   - attaches and detaches the person's roles (IAM groups) when grants change.

   The person never receives a key. Each cloud's own IAM then enforces access, and its audit trail (CloudTrail, GCP audit logs) names the person. On top of that, Nebula enforces its scopes, so access is checked twice. The redundancy is accepted on purpose.
4. **Every change goes through Nebula and is audited:** grants, revokes, onboarding, offboarding and branch or repo rules. Production-affecting grants and actions need a human approval in the Nebula UI.
5. **Offboarding is one action.** Disabling the person in Nebula removes every projection: it deletes their keys, detaches their groups, removes them from NetBird and GitHub, and drops their GCP bindings and DB users. Suspending their Google account is the backstop.

## Consequences

- Nebula's secret store and its provisioning credentials become the most sensitive assets in the company. They need:
  - isolation from preview workloads (the `preview/*` exposure fixed in Phase 0 of the SSO plan);
  - least-privilege provisioning roles, with a permissions boundary on everything Nebula creates under `/nebula/`;
  - break-glass access that does not depend on Nebula.
- Long-lived per-person AWS keys exist, but only inside Nebula. Rotation is automated: 30 days, then delete the old key.
- Every provisioner (AWS, GCP, GitHub, NetBird, Atlas) must be idempotent and must reconcile. Nebula regularly compares the real state with its records, and reports drift such as access granted outside Nebula.
- Scope today is topical, starting with the Nebula MCP and AWS. Each new system is added as a provisioner behind the same Person → role model, not as a separate allowlist.

## Open: where the later provisioners run

The GitHub, NetBird and GCP provisioners need org-admin credentials. They must not run in the cluster that also runs preview code (EKS-Twizz-NonProd). Options to decide before the first of them:
- a separate small cluster or account;
- a scheduled job with its own isolated role;
- a workflow in a locked-down repository that Nebula triggers.

## Open: streamlining roles across systems

The target is **one role catalogue in Nebula**. A role is a named bundle that maps to:

- an AWS IAM group;
- GCP role bindings;
- a GitHub team;
- a NetBird group;
- Nebula scopes.

Examples are `developer`, `operator`, `oncall-prod` and `capacity-prod`. Granting the role grants all of it, and revoking it removes all of it.

To evaluate before AWS grows beyond one account: **AWS IAM Identity Center** with Google Workspace as the identity provider (SAML plus SCIM), with permission sets driven by Nebula's roles. It gives per-person AWS identities without long-lived keys, and maps onto GCP, which already uses the same Google identities. If it is adopted, the Nebula-managed IAM users in point 3 are replaced by Identity Center users. The governance model above does not change.
