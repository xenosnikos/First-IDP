import type { Metadata } from "next";
import { auth } from "@/lib/auth";
import { redirect } from "next/navigation";
import { AccessView } from "@/components/access/access-view";

export const metadata: Metadata = { title: "Access" };
export const dynamic = "force-dynamic";

// Access (docs/NEBULA-SSO-PLAN.md §3): people and scopes. The router enforces `admin`.
export default async function AccessPage() {
  const session = await auth();
  if (!session?.user) redirect("/");
  return <AccessView />;
}
