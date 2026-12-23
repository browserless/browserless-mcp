# Connection details

Transport migration, saving binary results without loading them into the model, and native file staging. For setup, see the [README](../README.md).

## Migrating from legacy SSE

Remote connections use Streamable HTTP at `/mcp`. The legacy `GET /sse` and
`POST /messages` endpoints return 404, including in self-hosted
`TRANSPORT=httpStream` installs. Update your client's server URL to `/mcp` and
use `Authorization: Bearer <token>` for authentication. For clients that store
server bindings or credentials remotely, update those resources as well.
Streamable HTTP still uses SSE for streaming responses; `/mcp` streaming and
stdio connections remain supported.

## Authenticated artifact saving

On the full hosted surface, initialize a connection with the non-secret header `x-browserless-artifact-delivery: mcp-resource` to request metadata-only saved-file results. Omission preserves legacy HTTP guidance. Later requests may omit the header and inherit the session preference; reconnect to change it. This is a routing preference, not authorization or client capability negotiation. Local stdio is unchanged.

Save-mode results identify a `browserless-download://<id>/<encoded-filename>` resource and its filename, MIME type, decoded byte count and expiry. Explicit `resources/read` returns a binary `blob`, including for saved JSON; it never returns saved content as `text`. The short `browserless-download://<id>` upload handle remains distinct. Both MCP reads and existing `GET /download/:id` require authentication and token-derived ownership; knowing a URI does not authorize access. The first authorized consumption wins across both routes. Files expire after 15 minutes or earlier session cleanup. A failed delivery after consumption cannot be retried or automatically regenerated.

Saving without the binary payload entering model requests depends on how your MCP client reads resources. It needs an explicit reader that returns only saved-file metadata, plus copy approval; clients whose handling hasn't been tested aren't supported for this path.

Copying `blobSavedTo` from Claude Code's sensitive `~/.claude` directory requires permission approval. Check existence and byte count through filesystem metadata only. If approval is denied or unavailable, stop and report the failure; never use `Read`, `cat`, an image viewer or other content inspection of the source or destination as a save fallback. These instructions are not a client-enforced security boundary.

The native route enforces a conservative **10 MiB decoded** maximum before consumption. Claude Code rejects SSE events larger than 16 MB; the 50 MiB store ceiling is not a native-client transfer guarantee. Artifacts above 10 MiB may still be stored up to the 50 MiB ceiling until the 15-minute expiry or earlier session cleanup, but their native descriptors deliberately expose no URI or handle: saving and reuse are unsupported from those results. A previously known identifier remains subject to owner authentication and the HTTP 50 MiB limit; the native result is not an HTTP recovery path. Native results do not suggest local credential reads, shell-authentication fallbacks or inline payloads. New local-file uploads are unsupported in native HTTP mode while native staging is disabled; an existing unconsumed handle can still be reused. Client-side saved files, transcripts and diagnostics have their own retention; absence from model requests is not absence from the user's disk.

In native sessions, export/function binary results and smart-scraper attachments default to saving. `toDisk: true` also saves function/export JSON or text; smart-scraper requested text remains text. `toDisk: false` explicitly requests inline analysis and can expose the payload to the model. Legacy/stdio omission retains existing output. An inline PDF from `browserless_function` or `browserless_smartscraper` can also get a one-hour HTTP link or a local stdio file path that lasts up to 15 minutes, unless a saved `profile` was used. Agent screenshots retain their explicit `params.toDisk: true` selection. The restricted connector does not expose binary artifact resources or the new save parameters.

Replay playback is not a save-only operation: without an MCP Apps view, players at or below the existing inline limit still return HTML containing recording data in the tool result, including in native sessions. That content can enter model requests. Only saved replay files use metadata-only native descriptors; the delivery header does not make inline playback context-free.

## Native file staging (disabled by default)

The full HTTP surface advertises `browserless_stage_file` with the native
`openai/fileParams` file descriptor. It is absent from stdio and the compliant
surface. **Native downloads are currently disabled:** the production hostname
allowlist is empty, so every staging request fails before DNS or network access.
Tool inputs and environment variables cannot enable it.

The implementation accepts `file.download_url` and `file.file_id`, with optional
`file.mime_type` and `file.file_name`. Once trusted hosts are verified and enabled
in code, successful staging returns only `{ handle, filename, mimeType, size }`.
Pass the handle to `browserless_agent`'s `uploadFile`; handles belong to the
authenticated token, remain reusable for 15 minutes, and are not tied to an MCP
transport. Stored MIME is inherited unless the upload supplies an override.

The file store is process-local. Existing multipart `/upload` and
inline-content uploads are unchanged.
