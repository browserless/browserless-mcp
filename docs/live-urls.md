# Live URLs

Creating live viewer links for a running browser with `browserless_live_url` and `browserless_create_live_url`.

## Live URL instructions

`browserless_live_url` creates viewer links over REST for an existing browser.
It returns JSON without opening a widget for any action, including handoff
preparation, status, and close. On the full HTTP surface, use
`browserless_create_live_url({ browserId, ...options })` to create an inline live
viewer in MCP Apps clients. Its result always carries the widget data, because
some hosts mount the advertised widget without declaring MCP Apps support. This dedicated tool accepts
the same creation options without an `action` parameter. The original JSON result, including
the viewer URL, remains in `content` for clients that advertise Apps support
but do not render widgets. The widget reads its viewer URL from `_meta`; IDs
and lifetime metadata are available in `structuredContent`. Direct viewers do
not use the shared snapshot store. If a successful create cannot be embedded,
its JSON result is still returned instead of failing the mutation or creating
another link.

Only the dedicated creation tool advertises the direct viewer widget, so lifecycle
calls do not allocate empty app windows. The viewer's local disconnect timer
uses the server-reported remaining duration, not the client's wall clock. The
backend enforces the actual link lifetime, including for delayed or restored
results; the local timer is not an authorization check.

`status` and `close` return lifecycle results without embedding a viewer. Direct
creation does not keep the browser alive or pause automation. To pause an agent
for human input, use `handoff` → `browserless_show` and then `handoff_status`.

Set `action: "create"`, `browserId`, and `interactable: true` for an interactive viewer:

```json
{
  "action": "create",
  "browserId": "running-browser-id",
  "interactable": true,
  "instructions": {
    "layout": "panel",
    "format": "markdown",
    "title": "Complete sign in",
    "summary": "Enter your **verification code**.",
    "steps": ["Open your inbox", "Enter the code"],
    "currentStep": 2
  },
  "doneLabel": "Continue",
  "failLabel": "Need help",
  "requesterName": "Support"
}
```

Interactive `browserless_agent` live URLs and `browserless_live_url` interactive creates
and inline handoffs default to "Complete the step shown on screen, then use the
completion button." when `instructions` is omitted. Pass specific instructions
when possible. Agent links with `interactable: false` and view-only REST creates have no default
instructions. An explicit empty or whitespace-only string disables the card and
Done button for agent links and REST creates. Inline `handoff` requires nonblank
plain-text instructions when supplied; blank text is rejected.

Plain string instructions still work. With a string, use top-level
`instructionsTitle`, `steps`, `currentStep`, and `instructionsFormat`.
With an object, put these values inside `instructions` as `title`, `steps`,
`currentStep`, and `format`. Button labels and requester name stay top-level.
Titles allow 80 characters; up to 10 non-empty steps allow 300 characters each;
button labels allow 40 characters; requester names allow 60 characters.
`currentStep` is one-based and must refer to a supplied step. Summary text is
trimmed and capped at 2048 characters by the server. Steps-only cards are
supported. Markdown links must use HTTP or HTTPS. The server validates
cross-field constraints; deployments must support rich REST instructions.
