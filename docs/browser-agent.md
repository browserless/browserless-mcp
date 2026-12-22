# Browser agent options

Skills, the built-in proxy and OS personas for `browserless_agent`.

Against open-source Browserless, only the `modals`, `dynamic-content` and `tabs` skills load, and the proxy and personas aren't available. See [Self-hosting](../README.md#self-hosting).

## Skills

The server ships with a built-in library of **Skills** — on-demand recipes the agent can load to handle tricky page mechanics. Skills auto-inject into `browserless_agent` responses when their triggers fire (e.g. the agent hits a cookie banner), and can also be loaded manually via the `browserless_skill` tool.

| Skill             | Source                                                            | Purpose                                                                                                                      |
| ----------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `shadow-dom`      | [src/skills/shadow-dom.md](../src/skills/shadow-dom.md)           | Deep selectors and iframe targeting through shadow roots.                                                                    |
| `cookie-consent`  | [src/skills/cookie-consent.md](../src/skills/cookie-consent.md)   | Vendor-specific dismiss recipes (OneTrust, Cookiebot, Didomi, TrustArc, etc.).                                               |
| `modals`          | [src/skills/modals.md](../src/skills/modals.md)                   | Closing dialogs, alertdialogs, and overlay close-button heuristics.                                                          |
| `captchas`        | [src/skills/captchas.md](../src/skills/captchas.md)               | Using the `solve` command, response semantics, and escalation paths (Cloud only).                                            |
| `profile-import`  | [src/skills/profile-import.md](../src/skills/profile-import.md)   | Import the user's local Chrome/Brave/Edge sign-ins as a profile with the Browserless CLI (consent-gated, full surface only). |
| `dynamic-content` | [src/skills/dynamic-content.md](../src/skills/dynamic-content.md) | Choosing the right `wait*` method for async/AJAX/SPA content.                                                                |
| `snapshot-misses` | [src/skills/snapshot-misses.md](../src/skills/snapshot-misses.md) | Handling truncated/empty snapshots and image-rendered content.                                                               |
| `screenshots`     | [src/skills/screenshots.md](../src/skills/screenshots.md)         | When to screenshot vs. snapshot, scope and format choices.                                                                   |
| `tabs`            | [src/skills/tabs.md](../src/skills/tabs.md)                       | Multi-tab workflows and peek-without-switching via `targetId`.                                                               |

Load a skill explicitly:

```jsonc
{
  "method": "tools/call",
  "params": {
    "name": "browserless_skill",
    "arguments": { "id": "cookie-consent" },
  },
}
```

## Built-in proxy (`browserless_agent`)

Pass a top-level `proxy` object on `browserless_agent` to route the session through datacenter or residential IPs. Datacenter is cheaper per MB; residential is less likely to be blocked.

```jsonc
{
  "method": "tools/call",
  "params": {
    "name": "browserless_agent",
    "arguments": {
      "method": "goto",
      "params": { "url": "https://example.com" },
      "proxy": {
        "proxy": "residential",
        "proxyCountry": "us",
        "proxySticky": true,
      },
    },
  },
}
```

| Field                 | Notes                                                                                                                                         |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `proxy`               | `"datacenter"` for lower cost or `"residential"` when targets block datacenter traffic.                                                       |
| `proxyCountry`        | ISO-2 country code (`"us"`, `"de"`). Auto-normalized to lowercase. Non-letter values are rejected.                                            |
| `proxyState`          | US state name with whitespace replaced by underscores (`"new_york"`). Paid-plan gated — non-eligible tokens get a 401.                        |
| `proxyCity`           | City target. Paid/enterprise plan gated — non-eligible tokens get a 401.                                                                      |
| `proxySticky`         | Stable IP while the underlying WebSocket stays open. Reconnects (idle drop, network blip, browser crash) allocate a new sticky id and new IP. |
| `proxyLocaleMatch`    | Match `navigator` locale to the proxy IP country.                                                                                             |
| `proxyPreset`         | Residential-only named preset (e.g. `"px_amazon01"`). Available presets are plan-dependent — ask Browserless support for your list.           |
| `externalProxyServer` | Bring-your-own upstream, e.g. `http://user:pass@host:port`. Must be `http://` or `https://`.                                                  |

> **Note:** Geo, sticky, and locale options require either a built-in `proxy` tier or `externalProxyServer`; `proxyPreset` requires `proxy: "residential"`. The MCP rejects unsupported combinations instead of letting the API silently ignore them.

The `proxy` object is read once at session creation. To change it, call `close` and start a new session — the agent client keys sessions on the proxy fingerprint, so passing a different config will land on a fresh WebSocket.

## OS persona (`browserless_agent`)

Agent sessions can opt into a coherent OS persona with top-level creation options:

| Field               | Notes                                                                                                                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `emulationOs`       | `"windows"`, `"macos"`, `"linux"`, `"android"`, or `"ios"`. Enables platform spoofing; `android` and `ios` select a mobile persona.                                                                    |
| `emulatedDevice`    | Mobile device slug (for example `"pixel-8"`, `"iphone-16"`, `"ipad-pro-11"`); used only with `emulationOs: "android"` or `"ios"`. An omitted or unknown slug lets the server pick a device.            |
| `deviceType`        | `"phone"` (default) or `"tablet"`. `"tablet"` selects an iPad and requires `emulationOs: "ios"`; Android accepts only `"phone"`. A named `emulatedDevice` of the other kind is rejected by the server. |
| `screen`            | Desktop screen in `WIDTHxHEIGHT` form.                                                                                                                                                                 |
| `deviceScaleFactor` | Desktop device pixel ratio: `1` or `1.25`.                                                                                                                                                             |
| `deviceSlot`        | Non-negative stable desktop-device slot; the server validates the account-specific range.                                                                                                              |

For example, `{ "emulationOs": "ios", "deviceType": "tablet" }` opens an iPad persona.

Set persona options on the first call before navigation and reuse the returned
`sessionId` afterward. Persona is fixed for the life of that browser session;
close it before selecting a different persona.
