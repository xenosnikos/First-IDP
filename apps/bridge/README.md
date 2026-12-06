# twizz-nebula bridge

Lets Claude Desktop and Claude Code reach Nebula's MCP endpoint (`https://nebula.prv.twizz.com/api/mcp`) with one
twizz.com Google sign-in (docs/NEBULA-SSO-PLAN.md §6). It is a single Node file with no dependencies
(`nebula-bridge.mjs`).

## What it does

- Forwards MCP messages from Claude to Nebula over the NetBird VPN.
- On first use, opens the browser on Nebula's sign-in (Google, twizz.com) and receives a one-time code on a loopback port.
- Swaps that code for a 12 h token and keeps the token in `~/.config/twizz-nebula/token.json` (mode 0600; on Windows in
  `%APPDATA%\twizz-nebula`).
- Claude Desktop and Claude Code read the same file, so one sign-in serves both.
- Nothing else on the laptop: no keys, no `gh`, no `gcloud`, no AWS CLI.

## Install

- **Claude Desktop:** double-click `twizz-nebula.mcpb`, or use Settings → Extensions → Install Extension.
- **Claude Code:** `claude mcp add --scope user nebula -- node /path/to/nebula-bridge.mjs`, or the `twizz-nebula` plugin.

Then connect NetBird and use any Nebula tool. The browser opens once for sign-in.

## Build the Desktop extension

Copy `nebula-bridge.mjs` to `mcpb/server/`, then run `npx @anthropic-ai/mcpb pack mcpb twizz-nebula.mcpb`.

## Settings and sign-out

- `NEBULA_URL` overrides the address (default `https://nebula.prv.twizz.com`).
- Sign out: delete `token.json`.
- An admin disabling the person in Nebula ends every token within 30 s.
