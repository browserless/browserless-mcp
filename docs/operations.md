# OpenTelemetry

Exporting metrics and logs from a self-hosted `httpStream` deployment.

On `httpStream`, set `OTEL_ENABLED=true` and `OTEL_EXPORTER_OTLP_ENDPOINT`
to a trusted collector's base URL. Metrics and stderr logs are exported over
OTLP HTTP/protobuf; tracing is disabled. `stdio` never starts this SDK.
`OTEL_METRIC_EXPORT_INTERVAL` controls the export interval in milliseconds
(default 60000, minimum 1000).

`OTEL_SDK_DISABLED=true` turns this export off, even when `OTEL_ENABLED=true` is set.
Unset it before you enable export.

If `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` is set, log records are still sent there
when `OTEL_SDK_DISABLED=true`. Unset it too to stop all OTLP log export.
