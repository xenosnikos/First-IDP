import type { Metadata } from "next";
import { auth } from "@/lib/auth";
import { redirect } from "next/navigation";
import { operatorFor } from "@/server/access";
import { prisma } from "@twizz-idp/db";
import { EnvironmentsGrid } from "@/components/environments/environments-grid";

export const metadata: Metadata = { title: "Environments" };
export const dynamic = "force-dynamic";

// Nebula's Environments surface: one preview card per named env in
// twizz-gitops/named-envs, with live Argo health read in-cluster. Reads via
// tRPC nebula.listEnvironments (every Argo app on non-prod, NAMED ones with
// the manifest); writes via the gated actions router, NAMED envs only.
export default async function EnvironmentsPage() {
  const session = await auth();
  if (!session?.user) redirect("/");
  const login = (session as { login?: string }).login ?? "";
  return <EnvironmentsGrid operator={await operatorFor(prisma, session)} login={login} />;
}
