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

## Open-source Browserless

Open-source Browserless has live URLs when it runs with `ENABLE_LIVE_URL=true`.
The server then lists `browserless_live_url` with a smaller set of options and
adds the `liveURL` method to `browserless_agent`. Without the setting, both are
absent. Older Browserless versions ignore the setting. If the tool is missing,
check that `GET /chromium/agent/capabilities` reports `rest-live-viewer` as
available, and update Browserless if it does not.

| Option         | `browserless_live_url` default      | `liveURL` default                   |
| -------------- | ----------------------------------- | ----------------------------------- |
| `interactable` | `false`                             | `true`                              |
| `timeout`      | `900000`, which is the maximum      | `300000`                            |
| `quality`      | `70`                                | `70`                                |
| `type`         | `jpeg`                              | `jpeg`                              |
| `targetId`     | the most recently used tab          | the current tab                     |
| `instructions` | a generic text on interactive links | a generic text on interactive links |

`instructions` is plain text. `browserless_live_url` refuses every other option
by name, for example `steps` or `doneLabel`. `browserless_create_live_url` and
the `handoff` and `handoff_status` actions are not available.

To hand a step to a person:

1. The agent runs `liveURL` with `interactable: true` and `instructions` as the
   last command of its call, with `keepSessionAlive: true`.
2. The agent gives the person the link. The person does the step, clicks Done and
   replies in the chat.
3. The agent calls `browserless_live_url` with `action: "status"` and the
   `browserId` and `liveURLId` that `liveURL` returned.
4. When `reason` is `userDone`, the agent takes a fresh snapshot in the same
   session and goes on.

Links start with the `EXTERNAL` address of the Browserless server, so set it to an
address that the person can open. Anyone who has a link can use it until it ends,
and one person can use it at a time. A link also ends when its browser session
does, so start Browserless with a `TIMEOUT` of several minutes.
