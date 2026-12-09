# Operations and telemetry

Telemetry, analytics delivery and failure diagnostics for hosted `httpStream` deployments.

## Hosted OpenTelemetry

On `httpStream`, set `OTEL_ENABLED=true` and `OTEL_EXPORTER_OTLP_ENDPOINT`
to a trusted collector's base URL. Metrics and stderr logs are exported over
OTLP HTTP/protobuf; tracing is disabled. `stdio` never starts this SDK.
`OTEL_METRIC_EXPORT_INTERVAL` controls the export interval in milliseconds
(default 60000, minimum 1000).

NodeSDK manages the providers and standard Node runtime instrumentation emits
`nodejs.*` and `v8js.*` metrics. Application session, tool, account and Redis
metrics remain under `browserless.mcp.*`. All duration metrics use seconds
(`s`), memory uses bytes (`By`), and request counters use `{request}`;
application callers still supply
milliseconds, converted once by the metric recorders.

`browserless.mcp.auth.duration` and `.auth.in_flight` cover POST authentication,
not whole request execution. `browserless.mcp.session.cleanup.age` covers tracked
MCP idle reaps and explicit/idle/cap agent cleanup, not every session close.
Sweep-discovered MCP age starts at discovery; agent age resets on reconnect.
`browserless.mcp.accounts.active` counts distinct token hashes per collection
window. Top-account counts are an INFO log with body event
`browserless.mcp.account.window`, `active_accounts`, and `top_accounts` (at most
20 `{hash, count}` entries), not persistent per-account metric series.
An idle window emits no account log. Stderr text is INFO, `console.warn` is WARN,
and arguments containing an `Error` are ERROR; stderr records carry
`log.iostream=stderr`. `OTEL_SDK_DISABLED=true` also disables hosted telemetry.

For dashboards based on the initial telemetry PR: replace custom event-loop
metrics with `nodejs.eventloop.*`, GC pauses with `v8js.gc.duration`, and active
resources with `v8js.resource.active`. Drop `_ms` from tool/upstream/Redis
duration names, use the auth and cleanup names above, and divide millisecond
thresholds by 1000. Replace `account.requests` queries with the window logs.
Duration histogram boundaries are also in seconds, covering sub-second Redis
operations through two-hour sessions. Amplitude event fields and timeout
configuration remain in milliseconds.

## Skill retrieval diagnostics

`Skill Retrieval Completed` emits once per actual remote skill fetch through
the existing analytics queue (when `ANALYTICS_ENABLED`, `SQS_QUEUE_URL`, and
`SQS_REGION` are configured). It is not duplicated through the SDK's
`AMPLITUDE_API_KEY` transport. Cache hits and concurrent callers sharing a fetch
do not emit another completion. Failed retrievals remain retryable on the next
call; this instrumentation adds no retries.

Fields are `result=hit|miss|error`, normalized `domain`, UUID `request_id`,
`source`, `attempt`, integer `duration_ms`, `stage=fetch|decode|validate`, and
available `http_status`. `skill_count` appears only on valid responses: positive
for hits, zero for misses. Errors carry `error_category=timeout|network_error|http_error|invalid_json|invalid_shape`.
Sources are `cli_agent`, `script_builder`, `autologin`, `agent_run`, `mcp_client`,
`claude-plugin`, or `unknown`. `claude-plugin` is the tag the Browserless Claude
Code plugin sends as `?mcpSource=claude-plugin`.
Each fetch currently has `attempt=1`; no run identifier is
available at these call sites, so `run_id` is omitted.
Domains outside the bounded hostname format become `invalid` without dropping
the completion from the denominator.

Matching `skill.retrieval.failed` WARN records are exported as OTLP/HTTP JSON.
With hosted telemetry enabled (see Hosted OpenTelemetry above), they go to
`OTEL_EXPORTER_OTLP_ENDPOINT` plus `/v1/logs`. Set
`OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` to a trusted collector's full `/v1/logs` URL
to send them somewhere else, or to export them without hosted telemetry. With
neither set, nothing is exported. Exports have a one-second deadline, at most 16 in-flight
requests, and no retry. Caught queue/skill analytics errors produce
`skill.telemetry.delivery_failed` with `originating_event` and the fixed
diagnostic category `delivery_error`, at most once per minute per process.
Exporter failures are swallowed without recursively reporting themselves.
No new log contains tokens, prompts, full URLs, response bodies, or recipe text.
The queue retains its existing authentication field, separately from log fields.

Example failure attributes:

```json
{
  "event.name": "skill.retrieval.failed",
  "result": "error",
  "domain": "shop.example",
  "request_id": "416e0409-25e2-4399-a3fa-6939f43a75e0",
  "source": "mcp_client",
  "attempt": 1,
  "stage": "fetch",
  "error_category": "http_error",
  "http_status": 429,
  "duration_ms": 17
}
```

Retrieval error rate is error completions / all completions. Hit rate is hit
completions / valid completions. Do not add the separate server `Skill Lookup`
events to either denominator. Tests use local/mock sinks; a configured exporter
or console message is not proof of remote receipt.

## Session and analytics-delivery diagnostics

On the full `httpStream` surface, each ready session emits an INFO `browserless.mcp.session.open`
OTLP record with `transport`, `auth_method`, `key_fp` (a 16-hex token fingerprint),
`source`, `client_family`, `user_agent_family`, and `usage_mode`. Known account IDs are included.
Client names/versions use 128-code-point escaped previews in both logs and queue events.
Source and UA families use known labels or `unknown`; no raw token or UA in log/event properties.
The compliant surface and stdio do not emit session-open records.

`MCP Session Started` uses only the existing authenticated analytics queue,
never the SDK transport: full-surface SSE sessions only, when analytics is
enabled. The queue consumer resolves identity using its authentication field.

`browserless.mcp.amplitude.delivery_failed` WARN records aggregate `event_type`,
integer `status`, sanitized `reason`, `count`, and `window_s=60`. Each window
holds at most 12 distinct keys plus one overflow record. Reasons drop text
after the first colon, redact key-like runs and email-like words, and escape a bounded preview.
One stderr summary per window replaces per-failure SDK lines; real status counts survive overflow.
Shutdown awaits final/in-flight exports with the exporter's one-second deadline.

### Connector analytics

The compliant surface sends `MCP Tool Request` events through the SQS analytics
queue only when `ANALYTICS_ENABLED=true`, the queue is configured, and the account
API confirms that the account hasn't turned connector analytics off. Consent
answers are cached for five minutes. Lookup failures prevent delivery and are
cached for one minute. The compliant surface never uses the Amplitude SDK key.

Events carry `surface: "connector"`, the authentication field used by the queue
consumer to resolve the account, and only the allowlisted tool, run, client,
settings, and result-count fields. A website URL is reduced to its hostname.
Search text and URL paths and query strings are not sent.

## Failure diagnostics

`MCP Tool Request` retains `analytics_version=2`, the existing coarse
`error_category`, `status_code`, timing and tool-specific properties. These
additive diagnostic fields are failure-only; a successful retry has none of them.

| Property               | Meaning                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `error_reason`         | `selector_miss`, `invalid_params`, `unknown_method`, `script_error`, `unauthorized`, `forbidden`, `not_found`, `server_error`, `session_lost`, `navigation_failed`, `timeout`, `rate_limited`, `no_results`, `response_too_large`, or `unknown`. Agent errors retain their existing detailed classification; local URL/batch validation is `invalid_params`. |
| `error_source`         | `validation`, `script`, `target_website`, `api`, `transport`, or `unknown`. This identifies the observed failure boundary, not blame. A 403 alone does not identify its source.                                                                                                                                                                              |
| `failed_command_index` | Zero-based index in the invocation's command batch, not the session-wide command counter. Omitted when setup/validation fails before a command starts.                                                                                                                                                                                                       |
| `failed_method`        | The failed command's recognized typed method name. Unrecognized free-form method names are omitted to avoid emitting arbitrary input; the index still identifies the command.                                                                                                                                                                                |
| `error_code`           | Allowlisted structured codes: the uppercase reason names above, `SELECTOR_NOT_FOUND`, `BROWSER_CRASHED`, `ECONNRESET`, `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `ETIMEDOUT`. Opaque/unrecognized codes are omitted, not copied into messages.                                                                                                               |
| `error_status_code`    | An integer HTTP status (100–599) carried by structured error metadata. Never extracted from error prose.                                                                                                                                                                                                                                                     |
| `error_status_origin`  | `api` for an observed API response/upgrade, `target_website` for a failed navigation result, otherwise `unknown`. Omitted when no structured status is available.                                                                                                                                                                                            |
| `error_message`        | A synthesized summary capped at 500 characters. Raw error messages, response bodies, HTML, scripts, selectors, credentials, cookies, authorization headers and URLs are never copied into this field.                                                                                                                                                        |

For `browserless_function`, `browserless_export` and `browserless_smartscraper`,
a failed result's recorded `status_code` sets the reason: 400 from the function
tool → `script_error` (source `script`), other 400 and 422 → `invalid_params`,
401 → `unauthorized`, 403 → `forbidden`, 404 → `not_found`, 408 → `timeout`,
429 → `rate_limited`, 5xx → `server_error`, anything else → `unknown`. Function and export statuses are the Browserless API's
(`error_status_origin=api`); smart scraper statuses are the target website's
(`error_status_origin=target_website`, `error_source=target_website`). A function
text result over the size limit is `response_too_large` (source `script`). Without
a status, the generic codes `INTERNAL_ERROR` and `TAB_NOT_FOUND` map to
`server_error` and `not_found`.

`status_code` keeps its original tool-specific meaning; the new status fields
do not replace it or turn successful target-page HTTP responses into failures.
HTTP failures retain API response status even when thrown. Codes are retained
when already available in structured errors or the JSON body read by the existing
4xx error handler; diagnostics do not read additional bodies on 5xx failures.

An unsuccessful search classifies the backend's `errorCode` (source `api`, kept
in `error_code`): `upstream_timeout` → `timeout`, `upstream_unavailable` →
`server_error`, `no_results` → `no_results`. One without structured evidence
reports `error_reason=unknown`
and `error_message="Unclassified search failure."`. Its legacy `user_error`
category remains for chart compatibility, not as evidence of caller fault.

Example breakdowns: filter `success=false` and group by `tool → error_reason`;
for agent calls, group by `failed_method → error_reason`; for HTTP failures,
group by `error_status_origin → error_status_code`. Missing fields in older
events mean unavailable instrumentation, not an `unknown` failure. There is no
historical backfill. Verify representative received events after deployment
before treating these properties as available in production.
