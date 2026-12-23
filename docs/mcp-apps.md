# Inline views (MCP Apps)

How the full surface renders replays, logs, run timelines, usage, Lighthouse scorecards, human handoffs and agent media inside MCP Apps clients.

## Inline session replay

On the full surface, an MCP Apps client uses two calls:

```text
browserless_sessions({ action: "replay", sessionId: "<recorded-session>" })
// Returns a compact summary, viewRef, expiresAt, and offline-player instructions.
browserless_show({ viewRef: "<returned-view-reference>" })
// Renders the prepared replay inline; does not repeat the recording download.
```

The player starts paused and includes play/pause, a keyboard-accessible timeline,
rewind, playback speed, skip-inactive, and fullscreen where the host permits it.
Controls follow the host's light/dark theme; the recorded page retains its own
appearance. UI scripts, styles, and rrweb are bundled, with no runtime CDN.
External assets referenced by recordings are blocked by the widget's CSP;
embedded assets remain available.

Replay events travel in widget-only metadata. Complete results above 2 MiB use
`browserless_view_data`, an app-only reader with bounded gzip/identity pages
(128 KiB maximum reply, 50 MiB maximum decoded recording). This reader does not
render a widget and should never be called by the model to inspect raw events.

References are owned by the authenticated caller/account and API scope, expire
after 15 minutes, and survive MCP transport reconnects. Every show/read rechecks
source access; deleted recordings and revoked API keys fail closed. OAuth follows
the server's existing verification-cache policy. Loading/retries never extend
the deadline. Keep the original offline-player fallback if a view expires.
Clients without MCP Apps retain the existing replay output.

Snapshots are bounded and process-local. Deploy with routing that keeps prepared
views on the owning process; shared view storage is required for arbitrary
cross-worker reads. Restart or eviction makes a view unavailable and never
reruns the original operation. Replay presentation tools/resources are absent
from the compliant surface, whose existing tool list is unchanged.

## Inline request-log explorer

On the full surface, MCP Apps clients can inspect logs without copying the
complete result into the conversation:

```text
browserless_logs({ levels: ["ERROR", "WARN"], limit: 50 })
browserless_show({ viewRef: "<returned-view-reference>" })
```

The explorer shows timestamp, severity, endpoint/event, outcome/status,
category/reason, duration, units, and region. Expand a row for every returned
field, including the complete message, target URL, request ID, and session ID.
IDs have Copy buttons when the host grants clipboard write access. URLs remain
plain text and never open automatically.

On hosts that support both model-context updates and widget messages, select up
to 25 rows and choose **Diagnose selected**. Nothing is shared by that action
until you confirm the preview. The 64 KB payload includes only allowlisted fields;
URL queries and recognized secret patterns are stripped, and session and API key
IDs are excluded.

Filters cover the tool's existing time range, severity, endpoint, outcome,
category, reason, request ID, target URL, event names, API key, page size, and
ordering. Omitted time bounds use the account plan's server-defined window;
retention errors appear in the widget. Refresh, Apply filters, and Load more
call the authorized read-only logs tool through the bridge, without a new chat
turn or another widget. Overlapping pages are deduplicated. Loaded entries are
bounded to 500 rows and 2 MiB; each result page is limited to 100 rows and 1 MiB.
If a result cannot fit in a view or storage is full, the tool returns its
existing Markdown result instead of failing the log read.

When a view is prepared, rows, filter values, and opaque pagination cursors
travel in widget-only metadata. Model-visible results contain a compact
summary and view reference. The Markdown fallback includes entries and the
next-page cursor as before. A mounted explorer that receives this fallback
keeps its last successful snapshot and offers Retry.
It also explains how to request the logs as text in chat and suggests narrower
filters or fewer entries for large pages.
Prompt text and filter values are excluded from logs-tool analytics. Existing
Markdown output is unchanged for clients without MCP Apps. The compliant
connector remains unchanged.

Snapshots expire after 15 minutes and share the existing bounded, process-local
view store. Display rechecks account access. Refresh and pagination prepare a
new snapshot; the mounted explorer adopts its expiry while older references
keep their original deadline. Errors preserve the last successful result;
expiry, cancellation, and loss of access stop further reads. Host locale and
timezone control displayed timestamps.

## Inline agent run timeline

Use `browserless_agent_runs` with `action: "list"` to find recent hosted runs,
then use `action: "get"` with a `run_…` ID. Pass its returned `viewRef` to
`browserless_show` to inspect ordered actions, notes, and the result. Clients
without MCP Apps receive a text timeline instead.

Show one run per chat turn. A widget instance displays one timeline, and a
host can reuse it for later results in the same turn. If asked for several
runs, summarize the others in text and offer to open each in a separate turn.
Do not report those runs as displayed inline.

A view lasts up to 15 minutes and ends earlier if the run expires. Only active
runs can be refreshed. Paused runs show why they are waiting, without takeover
links or instructions. The HTTP transport can display a finished run's final
screenshot when one was captured. These reads never start, continue, cancel,
or repeat a run. Available on the full surface only.

## Inline account usage and active sessions

On the full surface, MCP Apps clients can display account snapshots:

```text
browserless_usage({ timeframe: "day" })
browserless_show({ viewRef: "<returned-view-reference>" })

browserless_sessions({ action: "active" })
browserless_show({ viewRef: "<returned-view-reference>" })
```

Usage shows billed units against the plan allotment, highlights overage, and
shows request counters when available. Billing-period units always cover the
whole account; the hour/day/week selector applies only to request counters and
preserves any API-key filter. Empty request counters never erase billed usage.
Missing values remain unavailable.

Active sessions shows the browser ID, browser name/type, start time, and elapsed
time at the snapshot. The API does not provide page URLs. Refresh preserves the
original limit/skip filters and never stops or reconnects a browser.

Both controls call the original data tool through the widget bridge and update
the mounted view without another chat turn or `browserless_show` call. Refresh
errors preserve the last successful snapshot with a retry option. There is no
automatic polling. Snapshots are independent, owned, bounded, and expire after
15 minutes; refreshing prepares a new reference and never renews an old one.
The mounted widget adopts the new snapshot's expiry after a successful refresh.
Showing a snapshot rechecks account access under the current credential.
Clients without MCP Apps retain their original text output. These tools and
widgets remain absent from the compliant connector.

## Inline Lighthouse scorecard

In MCP Apps clients, `browserless_performance` displays a scorecard directly
from the completed audit. Select a category and expand its initially collapsed
failing-audits section to see every failure, ordered by reported savings.
Expand a row for its description and reported savings. Five Lighthouse lab
metrics accompany performance results. Missing categories are omitted; null
scores and missing measurements remain unavailable. Scores use Lighthouse's
0–49, 50–89, and 90–100 bands and follow the host's light/dark theme.

The scorecard receives a bounded, typed summary rather than the raw report.
It works on both surfaces without making another API request or loading
external assets. Both surfaces also register `browserless_performance_run`
(app-only) and `browserless_performance_result`, which reads a completed
audit for follow-up questions, alongside the scorecard's self-contained UI
resource. Clients without MCP Apps keep their existing text
output; the full surface also retains its JSON report download.

On hosts with both chat capabilities, choose **Explain these failing audits** for
the current category or **Suggest fixes** for a measured metric. These actions
preview up to 25 allowlisted records (64 KB maximum) and require confirmation
before sharing. The target URL's query string and recognized secret patterns
are stripped. The existing automatic audit summary is unchanged.

## Inline human handoff

When an agent needs a person to complete a step, keep its existing browser open
and prepare a handoff through `browserless_live_url`. The full HTTP surface and
an MCP Apps client are required:

```text
browserless_live_url({
  action: "handoff",
  sessionId: "<existing-agent-sessionId>",
  instructions: "Complete the verification, then choose Done.",
  timeout: 300000
})
browserless_show({ viewRef: "<returned-view-reference>" })
```

The widget embeds the existing interactive Live URL viewer, including its Done
and Couldn't finish controls, and offers an external-viewer link when embedding
is blocked. Its live capability stays in widget-only metadata. Reopening a view
only reads the existing handoff; it never creates another link or browser.

Browser commands are blocked while a person has control. The widget reads
`browserless_handoff_state`, an app-only tool, to confirm the backend outcome.
After the person replies in chat, call `browserless_live_url` with
`action: "handoff_status"` and the original `viewRef`. Resume with a fresh
snapshot in the same session only when the reason is `userDone`. Failure,
expiry, disconnection, and unavailable status do not count as success.
After Done is confirmed, the widget asks the person to return to the conversation
and type “Continue”. It does not send an automatic follow-up.

A temporary status-check failure leaves the live viewer open and asks the person
to check status again before continuing. Confirmed closure, expiry, or loss of
access removes the viewer. Explicit session close cancels its handoff; closed or
retired widgets stop polling.

Handoffs default to five minutes, capped by the backend's browser deadline and
15-minute link limit. Creating, opening, or polling a handoff never extends the
browser deadline. References are caller-bound and process-local, with at most
four unresolved handoffs per caller and 500 across the process. At either limit,
a new handoff replaces the oldest expired one within that limit, and is refused
when none has expired. Open handoffs are never replaced. Expired or disconnected
handoffs still block automation and browser replacement until they are replaced or
explicitly closed with the original session handle; completion releases the guard. These guards
do not keep expired browsers alive. Reads recheck backend authorization, and an
old view cannot release a newer handoff. The five-tool connector is unchanged.
Clients without MCP Apps can continue using the agent's existing `liveURL`
command for external viewers.

Modern backends return `browserId` with the live capability. For older Docker
runtimes, MCP resolves the owned page through `/sessions` and replaces the old
capability before publishing a fresh viewer. Ambiguous targets fail without
launching another browser. The pause applies to commands through this MCP
process; independent clients can still control the browser. Hosted `/agent/run`
handoffs are a separate flow.

### Local Docker and ngrok

The development runner serves MCP and proxies the existing Live URL viewer on
one origin. It uses the existing Browserless Docker instance on port 5555;
it does not start or modify the container. Build first, then run:

```sh
# Replace browserless-5555 with your container's name. If you already exported
# BROWSERLESS_TOKEN yourself, skip the next line so it isn't overwritten.
export BROWSERLESS_TOKEN="$(docker exec browserless-5555 printenv TOKEN)"
BROWSERLESS_API_URL=http://localhost:5555 \
BROWSERLESS_PUBLIC_URL=https://YOUR-DOMAIN.ngrok-free.dev \
PORT=8080 npm run start:local
```

In another terminal:

```sh
ngrok http http://127.0.0.1:8080 --url=https://YOUR-DOMAIN.ngrok-free.dev --inspect=false
```

Use No authentication in the MCP client and connect to
`https://YOUR-DOMAIN.ngrok-free.dev/mcp?token=<BROWSERLESS_TOKEN>`. Keep the token
private. `BROWSERLESS_PUBLIC_URL` changes only the viewer origin; backend API
requests stay on localhost. The runner disables OAuth, analytics, and compliance
mode for local testing. Its gateway listens on loopback and uses port 8088 for
the internal MCP process (`MCP_INTERNAL_PORT` can change it).

## Inline agent screenshots and recordings

On the full HTTP surface, MCP Apps clients can display screenshots and completed
WebM recordings from `browserless_agent`. Set `MCP_BASE_URL` to the server's
public HTTPS origin (HTTP loopback is supported for local testing). The agent
keeps its existing text and image output and adds an exact `viewRef` in text
when a media view is prepared. Pass that reference to `browserless_show`:

```text
browserless_agent({ commands: [{ method: "screenshot", params: {} }] })
// Keeps the captured image and returns instructions containing its viewRef.
browserless_show({ viewRef: "<returned-view-reference>" })
// Displays the stored capture without repeating browser actions.
```

For video, set `record: true` on the call that opens the browser, then start
recording, perform the requested browser actions, and call
`stopRecording`. Display the reference returned by the call that completes the
recording. For example, a user can ask: "Go to browserless.io, record the page
while scrolling to the bottom, and show me the video inline."

The gallery contains captures from one tool call, with keyboard navigation,
zoom, Save, and fullscreen controls. Recordings use native video controls.
Preview bytes load directly from the MCP server through opaque, expiring bearer
URLs in widget-only metadata. Anyone holding a preview URL can fetch that
artifact until expiry; preview and Save requests are repeatable and do not
consume the original single-use download.

Views expire after 15 minutes and share a 64-view, 128 MiB budget. Each caller
scope retains at most four views across widget kinds. When the store is full,
the caller using the most gives up its oldest view first. A view that would only
fit by removing views from callers using less is not created, and the tool returns
its usual text or image result. A gallery shows the first 12 valid captures, each at most 50 MiB; its
summary reports when more captures were returned. Empty screenshots and
screenshots larger than 50 MiB are left out, and the gallery shows the other
valid captures. Empty recordings are also left out, and a recording larger than 50 MiB isn't
saved: stopping it returns an error asking for a shorter clip. Preview files are removed on expiry
or eviction. Before the first media view is created, cleanup removes stale
files left by exited processes, including files with the current process's
reused PID. Storage remains process-local, so deployments must route requests to
the owning process. Without MCP Apps support or a valid public origin, the
agent retains its existing output without preparing a widget.
