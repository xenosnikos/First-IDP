"use client";

// Access (docs/NEBULA-SSO-PLAN.md §3, ADR-004): who is a Nebula person, and what each may
// read or do. Admins only; the server enforces every rule (no self-change, only scopes you
// hold, production scopes not here until Phase 3). This page only shows and asks.
import { useState } from "react";
import { trpc } from "@/lib/trpc-client";
import { Button } from "@/components/nebula/button";
import { Pill } from "@/components/nebula/pill";
import { Field, inputStyle, Muted, PageHeader, Plate } from "@/components/nebula/plate";

const PROD = new Set(["read:production", "capacity:production"]);

export function AccessView() {
  const utils = trpc.useUtils();
  const list = trpc.access.list.useQuery(undefined, { retry: false });
  const setScopes = trpc.access.setScopes.useMutation({ onSuccess: () => utils.access.list.invalidate() });
  const setDisabled = trpc.access.setDisabled.useMutation({ onSuccess: () => utils.access.list.invalidate() });
  const upsert = trpc.access.upsertPerson.useMutation({ onSuccess: () => utils.access.list.invalidate() });
  const [email, setEmail] = useState("");
  const [login, setLogin] = useState("");
  const error = setScopes.error?.message ?? setDisabled.error?.message ?? upsert.error?.message;

  if (list.error) {
    return (
      <Plate>
        <PageHeader title="Access" kicker="people and scopes" />
        <Pill word="DENIED" title={list.error.message} /> <Muted>{list.error.message}</Muted>
      </Plate>
    );
  }
  if (!list.data) return <Muted>loading…</Muted>;
  const { scopes, people } = list.data;

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <PageHeader title="Access" kicker="people and scopes (admins)">
        <Muted>Production scopes change only through the seed script until second-admin approval ships (Phase 3).</Muted>
      </PageHeader>
      {error && <Muted style={{ color: "var(--n-ember)" }}>{error}</Muted>}
      <Plate>
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
          <thead>
            <tr>
              <th style={{ textAlign: "left", padding: 6 }}>person</th>
              {scopes.map((s) => (
                <th key={s} style={{ padding: 6, fontWeight: 400 }} title={PROD.has(s) ? "production: second admin required (Phase 3)" : undefined}>
                  {s}
                </th>
              ))}
              <th style={{ padding: 6 }} />
            </tr>
          </thead>
          <tbody>
            {people.map((p) => (
              <tr key={p.id} style={{ borderTop: "1px solid var(--n-hairline)", opacity: p.disabled ? 0.5 : 1 }}>
                <td style={{ padding: 6 }}>
                  <div>{p.googleEmail ?? <em>no Google account linked</em>}</div>
                  <Muted>{p.githubLogin ?? "no GitHub login"}{p.disabled ? " · DISABLED" : ""}</Muted>
                </td>
                {scopes.map((s) => (
                  <td key={s} style={{ textAlign: "center", padding: 6 }}>
                    <input
                      type="checkbox"
                      aria-label={`${s} for ${p.googleEmail ?? p.githubLogin}`}
                      checked={p.scopes.includes(s)}
                      disabled={setScopes.isPending}
                      onChange={(e) => setScopes.mutate({ id: p.id, scopes: e.target.checked ? [...p.scopes, s] : p.scopes.filter((x) => x !== s) })}
                    />
                  </td>
                ))}
                <td style={{ padding: 6 }}>
                  <Button variant={p.disabled ? "quiet" : "danger"} disabled={setDisabled.isPending} onClick={() => setDisabled.mutate({ id: p.id, disabled: !p.disabled })}>
                    {p.disabled ? "enable" : "disable"}
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Plate>
      <Plate>
        <div style={{ display: "flex", gap: 12, alignItems: "end" }}>
          <Field label="twizz.com Google account">
            <input style={inputStyle} value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@twizz.com" />
          </Field>
          <Field label="GitHub login (optional)">
            <input style={inputStyle} value={login} onChange={(e) => setLogin(e.target.value)} placeholder="github-login" />
          </Field>
          <Button variant="ion" disabled={!email || upsert.isPending} onClick={() => upsert.mutate({ googleEmail: email, githubLogin: login || undefined }, { onSuccess: () => { setEmail(""); setLogin(""); } })}>
            add person
          </Button>
        </div>
        <Muted>New people start with no scopes.</Muted>
      </Plate>
    </div>
  );
}
