# Break-glass: SSH to the prod bastion over Tailscale

Set up on 2026-12-06. This is the way into production when NetBird or Nebula is down (ADR-004 requires break-glass that does not depend on Nebula). For AWS-side recovery, the owner uses the AWS root account; there is no SSM on the bastion.

## What exists

| Piece | Value |
|---|---|
| Bastion | EC2 `i-074fec0f9ef472d30` "Prod-Moly", 54.220.18.111, Ubuntu 22.04, user `ubuntu` (holds the EKS-Moly-Prod API allowlist path) |
| Tailscale on it | 1.106.4 from the signed apt repo; machine `prod-bastion-breakglass`, tag `tag:prod-breakglass`, no key expiry |
| Flags | `--ssh --accept-dns=false --accept-routes=false`; no exit node, no advertised routes. The tailnet cannot change how the bastion reaches prod. |
| Who | the tailnet owner only (policy below); Tailscale SSH in check mode, so a browser re-authentication at most every 12 h; only as `ubuntu`, never `root` |
| Network | outbound only (DERP / WireGuard); no security-group change was needed |

## Use it

```
ssh prod-bastion-breakglass
```

This needs this `~/.ssh/config` entry:

```
Host prod-bastion-breakglass prod-bastion-breakglass.tailea4429.ts.net
  User ubuntu
  ProxyCommand tailscale nc %h %p
  ServerAliveInterval 30
```

The first connection in a 12 h window prints a `login.tailscale.com` link: open it, sign in, and the session continues.

## Laptops that run NetBird and Tailscale together

NetBird installs a routing rule at priority 110 that sends everything into its own table, where the default route is NetBird's exit gateway. Tailscale's rule sits at 5270, so with NetBird connected, traffic to tailnet addresses goes into NetBird and SSH times out "during banner exchange". With NetBird down there is no conflict.

The fix is one rule above NetBird's. Tailscale's table holds only tailnet hosts, so anything else, including NetBird's own `100.78.x` peers, falls through unchanged:

```
sudo ip rule add to 100.64.0.0/10 lookup 52 priority 100
```

To make it survive a reboot, install it as a oneshot systemd unit (`tailscale-over-netbird.service`): ExecStart adds the rule, ExecStop deletes it, After `tailscaled.service` and `netbird.service`.

## Tailscale policy (admin console → Access controls)

```jsonc
"tagOwners": {"tag:prod-breakglass": ["autogroup:owner"]},
"grants": [
  { "src": ["autogroup:member"], "dst": ["autogroup:member"], "ip": ["*"] },   // own devices; tagged machines excluded
  { "src": ["<owner login>"], "dst": ["tag:prod-breakglass"], "ip": ["tcp:22"] }
],
"ssh": [
  { "action": "check", "src": ["autogroup:member"], "dst": ["autogroup:self"], "users": ["autogroup:nonroot", "root"] },
  { "action": "check", "checkPeriod": "12h", "src": ["<owner login>"], "dst": ["tag:prod-breakglass"], "users": ["ubuntu"] }
],
"tests": [ { "src": "<owner login>", "accept": ["tag:prod-breakglass:22"], "deny": ["tag:prod-breakglass:443"] } ]
```

Verified on 2026-12-06:

- the bastion's packet filter admits only the owner's 5 devices on port 22;
- one SSH rule (`ubuntu` allowed, `root` refused, check);
- the `sierra-ai` share was removed from this tailnet (it stays in its own owner's tailnet).

## Pitfalls met during setup

- **An untagged auth key joins the machine as an ordinary user device.** Then the tag-based policy does not apply and the key expires after 180 days. Re-join with a tagged key and `--force-reauth --advertise-tags=tag:prod-breakglass`.
- **The default policy (`"*" → "*"`) let every tailnet device reach the bastion on every port.** Remove it before relying on this path. The `tests` block above makes a save fail if access is widened again.
- **No SSH rule for the tag:** Tailscale SSH holds the connection without a banner, which also shows up as a banner-exchange timeout.

## Check it (from a NetBird path, or on the bastion)

```
sudo tailscale debug netmap | jq '{filter: .PacketFilter, ssh: .SSHPolicy.rules}'
tailscale status --self --json | jq '.Self | {Tags, KeyExpiry, Online}'
```

## Open

- The bastion security group `sg-02d9e3a7b7fa208e5` still allows SSH from `217.62.106.151/32`, which has no description and an unknown owner. Identify it or remove it.
- The other sources are EC2 Instance Connect (`18.202.216.48/29`) and the NetBird prod gateway (`15.222.70.236/32`).
