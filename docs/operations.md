# OpenTelemetry

Exporting traces, metrics and logs from a self-hosted `httpStream` deployment.

On `httpStream`, set `OTEL_ENABLED=true` and `OTEL_EXPORTER_OTLP_ENDPOINT`
to a trusted collector's base URL. The server exports MCP server spans to
`/v1/traces`, `mcp.server.operation.duration` and `mcp.server.session.duration`
histograms alongside its existing metrics to `/v1/metrics`, and stderr logs to
`/v1/logs` over OTLP HTTP/protobuf. `stdio` never starts this SDK.

Tool calls are always sampled. Set `OTEL_TRACES_SAMPLER_ARG` to control sampling
for other requests (default `0.01`, valid range `0`–`1`). `OTEL_TRACES_SAMPLER`
does not override this policy. Metrics are unsampled. The resource attribute
`browserless.mcp.surface` is `full` or `connector`, according to `MCP_COMPLIANCE_MODE`.

Traces use one-way hashes for session and owner identifiers. They omit tool
arguments and results, error messages, resource URIs and client addresses.
Unknown methods, notifications and requests rejected before dispatch do not
produce spans.

`OTEL_METRIC_EXPORT_INTERVAL` controls the export interval in milliseconds
(default 60000, minimum 1000).

`OTEL_SDK_DISABLED=true` turns this export off, even when `OTEL_ENABLED=true` is set.
Unset it before you enable export.

If `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` is set, log records are still sent there
when `OTEL_SDK_DISABLED=true`. Unset it too to stop all OTLP log export.
