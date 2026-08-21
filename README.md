# CF-ZT-Logoff

Reclaims Cloudflare Zero Trust (CF1) **license seats** occupied by users/devices, so the seat frees up for someone else. This is specific legacy VPN style deployments, where applications are **NOT** configured as Access Applications, thus preventing authentication events from firing. Instead, users only leverage the Cloudflare One Client (WARP Client) to connect a client-server app.

This replaces two earlier, separate tools ([warp-session-revoker](https://github.com/zerotrustguy/warp-session-revoker), [warp-reg-cleanup](https://github.com/zerotrustguy/warp-reg-cleanup)) that
revoked/deleted WARP device records but, importantly, **did not actually free a seat**. See
"How this works" below.

## What consumes a CF1 seat

A user's seat stays consumed if **any** of three things are still active for them, viewable per
user in the CF1 dashboard (Zero Trust > select a user > **Session Management** section):

1. **An active session**: a live Access/Gateway auth session for the user.
2. **An active device**: a WARP device registration tied to the user.
3. **A login**: an Access application authentication event.

This Worker only targets #2 (device activity, via the DEX toggle/last_seen_at signal described
below). It does not configure the native org-wide inactivity setting (that's done directly in the
Cloudflare dashboard, the admin UI only displays its current value for visibility) and it does
not directly clear an active session or an Access login record, if a user's seat still shows as
consumed after their devices are cleaned up, check Session Management for a lingering session or
recent login.

## How this works

A Cloudflare Zero Trust seat is consumed per **user identity**, not per device, and it is only
freed by removing the user from the seat. Cloudflare exposes a native setting for this
**Zero Trust > Settings > Admin Controls > "Remove inactive users from seats"**
(`user_seat_expiration_inactive_time` on the Access Organizations config), which automatically
frees a user's seat after N months of no Access app login *and* no Gateway/WARP device activity.
This setting is configured directly in the Cloudflare dashboard, not by this Worker. The admin
page just reads and displays its current value (`seatExpiration.ts`) for visibility.

The catch: Cloudflare determines "Gateway device activity" from the same `last_seen_at` field
that updates on every WARP background heartbeat every ~120s even while the WARP client toggle 
is switched off. So a device that stays enrolled keeps that clock reset forever regardless of 
whether the user ever touches the one app you care about, and the native setting would never 
see the user as inactive.

The real signal turned out to be **DEX's `warp-change-events` API**
(`GET /accounts/{account_id}/dex/warp-change-events`), which logs the actual WARP client
connect/disconnect toggle as discrete events (`type=toggle`, `toggle=on|off`), not a heartbeat.
So this Worker, on a schedule:

1. **Looks up each device's most recent toggle event** (`warpChangeEvents.ts`) over the last 7
   days (Cloudflare caps this endpoint's range at 7 days) and **revokes** any active device whose
   most recent toggle is `off` and older than `REVOKE_INACTIVE_DAYS` (`revokeAndCleanup.ts`),
   this is what stops the background heartbeat that would otherwise keep resetting the
   inactivity clock. **Fallback for devices with no toggle data at all** (`isStaleDevice` in
   `revokeAndCleanup.ts`): some devices never appear in `warp-change-events` (platform gap, or
   simply enrolled and never toggled). For those, `last_seen_at` is used instead, it's normally
   an unreliable staleness signal (see above, it heartbeats every ~120s regardless of app usage),
   but that's only true while the device is actually connecting. If `last_seen_at` is old, the
   device genuinely hasn't connected in that long, so it's safe to treat as stale precisely when
   there's no better signal. This fallback can be turned off with **`LAST_SEEN_FALLBACK=false`**
   (see below), leaving the actively-toggled-off signal as the only thing that ever revokes a
   device.
2. **Deletes** every revoked device registration account-wide, every run, as a backstop,
   Cloudflare's own guidance favors deleting a registration over just revoking it for durably
   removing a device's ability to reconnect.

The native seat-expiration setting itself (step above the two here, the thing that actually
frees a seat) must still be configured by hand in **Zero Trust > Settings > Admin Controls**; the
admin page just surfaces its current value above "Revoke threshold" so it's visible in one place.

**⚠️ Apparent platform limitation (observed, not documented)**: in
testing, `warp-change-events` produced toggle events for a Windows device but none for an Android
device on the same account, over the same window. Cloudflare's docs don't state a platform
support matrix for this endpoint either way, so this isn't confirmed as an official limitation,
but if it holds, a device on a platform that never emits toggle events will sit in "No data"
forever and **never** be caught by the automated revoke path, regardless of actual usage. If your
user base includes non-Windows/macOS/Linux devices (iOS, Android, ChromeOS), verify with
`scripts/query-warp-change-events.sh` against one of those devices before trusting this mechanism
for them.

**Turning the fallback off (`LAST_SEEN_FALLBACK`)**: the `last_seen_at` fallback is the only path
that revokes a device which never actively toggled WARP off, so it's also the only path that can
act on a device you have no direct usage signal for. Set `LAST_SEEN_FALLBACK` to `false` in
`wrangler.jsonc`'s `vars` block (see Setup) and a device with no toggle events in the last 7 days
is never marked Stale and never auto-revoked, however old its `last_seen_at` is, only an actual
`toggle=off` event older than `REVOKE_INACTIVE_DAYS` will revoke anything. Leave it at `true` (the
default) to keep the current behavior. Two things worth knowing before disabling it:

- Devices on a platform that never emits toggle events (see the warning above) become entirely
  untouchable by the automated pass, so seats held by long-abandoned enrollments of those devices
  will need the admin page's manual Revoke/Delete buttons.
- Those devices still show up in the admin UI (as "Unknown", under the collapsed "no toggle
  activity" section) and manual actions still unlock on them via the sibling rule, so nothing
  becomes invisible, it just stops being automatic.

The admin page shows the current state of this setting as a "Last-seen fallback: Enabled/Disabled"
card, and the collapsed no-toggle-data section says which mode it's in, so it's obvious at a glance
whether those devices are in scope for the next run.

**Why a 7-day lookback with a 3-day threshold is safe on a daily cron**: a device that toggles
off and never reconnects has its off-event visible in every day's query for a full week
afterwars, since the threshold (3 days) is comfortably inside the lookback window (7 days) and
the cron runs daily, the event is always caught and acted on long before it could age out of
range. If the DEX lookup fails for a run (permission/licensing issue), the Worker logs it and
revokes nothing that run rather than guessing, the registration-cleanup backstop still runs.
`REVOKE_INACTIVE_DAYS` must stay well under 7 for this to hold.

A small authenticated admin page (`adminUi.ts`) lists every device (with its most recent toggle-off
timestamp and status), lists currently-revoked registrations, and lets you manually revoke/delete
a single stale device or delete a revoked registration.

**Seats are per-user, not per-device**: a user can have several devices, and the seat only frees
once *all* of them look inactive account-wide, one stale device isn't enough. If a user has a
device that's genuinely still connecting (recent `last_seen_at`, no toggle data) alongside a
stale/revoked one, the automatic pass intentionally leaves the still-connecting one alone (it
might be in real use for something else). The admin UI surfaces this: once any of a user's devices
is Stale or Revoked, manual Revoke/Delete buttons unlock on the rest of that user's devices too
(labeled "user has a stale/revoked device"), and a page banner flags how many devices are in this
state, so you can review and act on them by hand.

**⚠️ Revoke/delete durability: confirmed via Cloudflare's docs, verify the timing on your account**

Cloudflare's [device registration docs](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/device-registration/)
confirm the re-registration risk applies to **both** revoke and delete identically: *"If a user
re-authenticates while the device registration is revoked, a new device registration will be
created"* (revoke), and *"If you delete a device registration, but the Cloudflare One Client
remains installed and is successfully able to re-authenticate, a new device registration will be
created"* (delete). Also confirmed: *"Deleting a device or a device registration does not affect
seat usage. Seats are tied to the user identity, not to individual devices"*, only removing the
user from the org frees the seat, exactly as described above.

So the real open question isn't "does Cloudflare secretly resurrect devices", it's **how long
your org's Access session/re-auth policy lets a client go before it must interactively
re-authenticate** (versus silently re-auth with a cached token/cert). A short interactive-only
session means a real gap after revoke/delete; a long-lived silent-refresh session means
near-instant reconnection with zero real user action, which would defeat this mechanism.

## Performance and cost on Workers

In virtually all realistic accounts, **this runs at $0/month on the Workers Free plan**. It's one
cron invocation a day plus light, human-driven admin UI traffic, nowhere near the Free plan's
100,000 requests/day, and CPU time is billed on active execution only (JSON parsing, comparisons),
not on time spent awaiting Cloudflare's API, so actual CPU-ms burned per run is well under the
10ms/invocation Free-plan cap even with a few hundred devices. Subrequests themselves aren't
billed on either plan.

**The real constraint is Cloudflare's hard per-invocation subrequest cap**, 50 on Free, 10,000 on
Paid (https://developers.cloudflare.com/workers/platform/limits/), not cost. Every paginated page
and every individual revoke/delete call is one subrequest, and they all land in the same
invocation (device listing, DEX toggle-event pages, one POST per device revoked, one DELETE per
registration cleaned up, the revoked-registrations listing). A small account stays comfortably
under 50; a larger one, or the first run clearing a backlog, can exceed it.

This Worker handles that itself rather than erroring mid-run:
- **`WORKER_PLAN` self-imposed subrequest budget** (`subrequestBudget.ts`): every scheduled run
  shares one budget (45 on `free`, 9500 on `paid`, both with headroom below Cloudflare's real
  cap) across device/DEX-event pagination and every revoke/delete call. Once it's spent, the run
  stops cleanly instead of throwing, no resume/queue logic is needed for that to be safe, since
  staleness is recomputed fresh from Cloudflare's API every run rather than from persisted state,
  so whatever's left is simply picked up on the next scheduled run. The admin page shows a banner
  after a manual "Run now" that hit the budget. Set `WORKER_PLAN=paid` once you're on Workers Paid
  to raise the ceiling, the $5/month flat minimum, not metered overage, is what you'd actually pay
  at this workload's scale.
- **`per_page` for the physical-devices/registrations list calls is 100** (`cloudflareApi.ts`).
  The OpenAPI schema documents no ceiling for these two endpoints, so this was initially raised to
  1000 to cut subrequests, but a real account returned `400 {"code":2750,"message":"invalid query
  parameter 'per_page': must be between 1 and 100"}`, confirming the actual server-enforced max is
  100 despite the schema's silence. Reverted. (DEX's `warp-change-events` is separately capped at
  50, and that one *is* documented and correctly enforced as such.)
- **Revoke/delete calls run in parallel batches of 6** (`processWithBudget` in
  `revokeAndCleanup.ts`), matching Cloudflare's guidance on simultaneous connections awaiting
  response headers per invocation, cuts run duration roughly N-fold over the previous one-at-a-time
  loop, without changing subrequest count or cost.

## Setup

**Prerequisites**
- Cloudflare account with Zero Trust enabled, WARP deployed, and **DEX enabled/licensed**
  (required for `warp-change-events`).
- Your Account ID (Account Tag).
- An API token with:
  - `Zero Trust: Edit`, devices and registrations (revoke/list/delete), and read access to the
    seat-expiration setting (`GET /access/organizations`, for display only, this Worker no
    longer writes to it). Confirmed empirically: `Account Settings: Edit` is **not** required for
    any of this.
  - `Account > Cloudflare DEX > Read`, required for `dex/warp-change-events`. Without it, the
    Cloudflare API returns a generic `403 Authentication error` (code `10000`) specifically on
    that endpoint even though every other call succeeds; the admin page surfaces this as a banner
    so it's easy to spot. This permission can be added to an existing token in the dashboard
    without regenerating its value.

**Secrets** (`wrangler secret put <NAME>`, or Worker → Settings → Variables → Encrypted). Set once;
deploys never touch them, and the values can't be read back out of the dashboard:

| Name | Required | Purpose |
|---|---|---|
| `API_TOKEN` | yes | Cloudflare API token, scopes above |
| `ACCOUNT_ID` | yes | Your Cloudflare account ID |
| `ADMIN_TOKEN` | yes | Password for the admin UI (HTTP Basic Auth, username is ignored) |

**Plain-text variables**, the behavior settings, versioned in `wrangler.jsonc`'s `vars` block:

| Name | Shipped value | Purpose |
|---|---|---|
| `REVOKE_INACTIVE_DAYS` | `3` | Days a device's most recent WARP toggle-off may age before its session is revoked. Must stay well under 7 (see above) |
| `LAST_SEEN_FALLBACK` | `true` | Set to `false` so only devices with an actual WARP toggle-off event are revoked, never ones judged stale from `last_seen_at` alone, see "How this works" above |
| `DRY_RUN` | `true` | Logs intended actions without calling revoke/delete. **Ships on** so a fresh deploy can't delete anything before you've read a run's logs, set to `false` when you want it acting for real |
| `WORKER_PLAN` | unset (`free`) | Set to `paid` if this is deployed on a Workers Paid plan, to raise the self-imposed subrequest budget, see "Performance and cost" above |

⚠️ **`wrangler.jsonc` wins on every deploy.** `wrangler deploy` (and Workers Builds, and the
Deploy-to-Cloudflare button) replaces the Worker's plain-text variables with exactly what's in that
`vars` block, so editing one of these in the dashboard is a temporary override that the next deploy
silently undoes, most importantly `DRY_RUN`, which reverts to `true` and quietly stops the Worker
from actually revoking anything. Change these in `wrangler.jsonc` and redeploy to make a change
stick. Secrets are unaffected either way.

Editing them in the dashboard is still the right move for a quick experiment (flip `DRY_RUN` to
`false` for one manual run, watch what happens, then let the next deploy put it back).

**Deploy**

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/jrutski/Cloudflare-One-Logoff)

```
npm install
npx wrangler deploy
```

The scheduled job runs daily at 08:00 UTC by default, edit `triggers.crons` in
`wrangler.jsonc` to change the cadence, then redeploy.

**Admin UI**: visit the Worker URL in a browser; it will prompt for HTTP Basic Auth (any
username, password = `ADMIN_TOKEN`). This is a baseline guard only. For real production
protection, put the Worker route behind a Cloudflare Access policy with MFA as well.

**Manually triggering a run**: Cloudflare does not provide a dashboard "run now" for a deployed
Worker's cron trigger, the only documented on-demand testing endpoint
(`/cdn-cgi/handler/scheduled`) only works against `wrangler dev` locally, not a live deployment.
So the Worker exposes its own: click **"Run now"** on the admin page, or:
```
curl -u admin:$ADMIN_TOKEN -X POST https://<worker-url>/run
```
returns a JSON summary of what the run did (or would do, under `DRY_RUN`). The browser button
redirects back to the dashboard; non-browser callers get the JSON directly.

## Development

```
npm test        # unit tests (vitest + @cloudflare/vitest-pool-workers, mocked Cloudflare API)
npx wrangler dev # run locally
```

`scripts/query-warp-change-events.sh` queries the raw DEX `warp-change-events` API directly
against a real account, useful for checking retention/licensing/token scope before trusting the
Worker's own use of it. See the script's header comment for usage.
