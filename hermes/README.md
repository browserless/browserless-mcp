# Browserless plugin for Hermes Agent

Run [Hermes Agent](https://github.com/NousResearch/hermes-agent)'s browser on
[Browserless](https://browserless.io) cloud browsers: stealth mode, residential proxies, ad blocking and
captcha solving, with no local Chrome needed.

This is a Hermes **browser provider** plugin. Hermes keeps its own browser tool (`browser_exec` in Hermes 1.0);
the plugin supplies the browser it drives.

## Installation

Requires Hermes Agent 0.21.6 or later. These steps are for Hermes 1.0; see
[Hermes 0.x](#hermes-0x) if you haven't upgraded.

```bash
hermes plugins install browserless/browserless-mcp/hermes --enable
hermes config set browser.cloud_provider browserless
```

You can also pick **Browserless** under _Browser Automation_ in `hermes tools`. There's nothing else to install:
Hermes 1.0 drives the browser with its `browser_exec` tool, which runs on browser-harness, bundled with Hermes.

Only install plugins from sources you trust. Start a new Hermes session after installation.

## Authentication

Get an API token from your [Browserless account](https://www.browserless.io/account) and add it to
`~/.hermes/.env` (or your `HERMES_HOME`). Never paste it into chat or commit it:

```bash
BROWSERLESS_TOKEN=your-token
```

## Try it

```bash
hermes -t browser,terminal -z 'Open https://news.ycombinator.com and tell me the top 3 story titles'
```

`-t browser,terminal` makes Hermes use its browser tool (and so Browserless) rather than its web search/extract
tools. Include `terminal`: Hermes 1.0 only offers `browser_exec` when the `terminal` toolset is on.

### Hermes 0.x

Hermes before 1.0 has separate browser tools (navigate, snapshot, click, …) driven by
[agent-browser](https://www.npmjs.com/package/agent-browser). Also run
`hermes config set browser.backend off` (otherwise Browser Use mode takes over when `uvx` or `browser-use` is
on your PATH), install agent-browser with `npm install -g agent-browser` (or Hermes falls back to `npx`), and
use `-t browser` in the example above.

When you upgrade to Hermes 1.0, the plugin and its settings carry over. Hermes drops `browser.backend` with a
one-time notice, and agent-browser is no longer used.

## Settings

Set these in `~/.hermes/.env` or the environment.

| Variable                         | Default                                 | Meaning                                                                                                                      |
| -------------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `BROWSERLESS_TOKEN`              | — (required)                            | Browserless API token                                                                                                        |
| `BROWSERLESS_BASE_URL`           | `https://production-sfo.browserless.io` | Region endpoint, e.g. `https://production-lon.browserless.io`                                                                |
| `BROWSERLESS_STEALTH`            | `true`                                  | Stealth browser: hides `navigator.webdriver` and the "HeadlessChrome" user agent                                             |
| `BROWSERLESS_PROXY`              | unset                                   | `residential` routes traffic through a residential IP (uses more plan units)                                                 |
| `BROWSERLESS_PROXY_COUNTRY`      | unset                                   | Proxy exit country, e.g. `us`, `gb`, `de`                                                                                    |
| `BROWSERLESS_PROXY_STICKY`       | `true`                                  | Keep the same proxy IP for the whole session                                                                                 |
| `BROWSERLESS_SOLVE_CAPTCHAS`     | `false`                                 | Browserless detects and solves captchas (reCAPTCHA, Cloudflare, …) automatically                                             |
| `BROWSERLESS_BLOCK_ADS`          | `false`                                 | Block ads and trackers                                                                                                       |
| `BROWSERLESS_EXTRA_QUERY`        | unset                                   | Extra launch parameters appended as-is, e.g. `humanlike=true`                                                                |
| `BROWSERLESS_SESSION_TIMEOUT_MS` | `600000`                                | Max browser lifetime; lowered automatically to your plan's maximum                                                           |
| `BROWSERLESS_KEEPALIVE_MS`       | `60000`                                 | How long the browser survives a dropped connection                                                                           |
| `BROWSERLESS_UPSTREAM`           | `auto`                                  | `auto` (reconnect, falling back to the session API), `reconnect`, or `session`                                               |
| `BROWSERLESS_MUX_LOG`            | unset                                   | File path for a connection log (tokens redacted), useful for troubleshooting                                                 |
| `BROWSERLESS_SOURCE_TAG`         | `true`                                  | Identify the plugin's connections to Browserless by User-Agent (`browserless-hermes-plugin/<version>`); `false` turns it off |

## How it works

For each Hermes browser task the plugin starts one Browserless browser and a small local CDP multiplexer
(`ws://127.0.0.1:<random port>/devtools/browser/<secret>`). Hermes connects its clients (`browser_exec`'s
browser-harness, or the agent-browser daemon in Hermes 0.x, plus its CDP supervisor) to that local address, and they all share a single connection to Browserless.
Your token is sent only to Browserless; Hermes' own clients never see it.

The local listener accepts CDP commands up to 16 MiB per WebSocket message (UTF-8 bytes for text,
including all fragments), with compression disabled. Larger commands close only the sending client's
connection with code 1009. This leaves room for multi-megabyte scripts and uploads; split larger inputs
into smaller commands. Browser-to-client responses, such as screenshots and PDFs, are not capped by this
inbound limit.

The plugin keeps the browser alive across brief network drops (it reconnects to the same browser and page),
starts a fresh browser when your plan's session limit is reached, and closes the browser when the task ends,
on Ctrl+C, or when Hermes exits.

## Tips

- **One Hermes task = one Browserless browser.** It counts once toward your plan's concurrent-browser limit;
  parallel subagents each get their own browser.
- **Bot detection.** Stealth is on by default. For sites that block datacenter IPs, add
  `BROWSERLESS_PROXY=residential`. Some sites still block automated traffic even then.
- **Captchas.** With `BROWSERLESS_SOLVE_CAPTCHAS=true` (works best together with the residential proxy),
  Browserless solves detected captchas immediately on its side, so no waiting is needed. The captcha widget may
  still _look_ unsolved (e.g. an unticked reCAPTCHA checkbox); submit the form normally.
- **Passwords.** Hermes' agent won't type passwords itself; store them with `hermes vault add` and it fills
  them from the vault.
- **Quote prompts with single quotes** in zsh: `!` inside double quotes triggers history expansion.
- **Local URLs** (`localhost`, LAN addresses) are sent by Hermes to a local browser, not to Browserless,
  which can't reach your machine.
- Stealth, proxy, captcha and ad-block settings apply in the default reconnect mode, not with
  `BROWSERLESS_UPSTREAM=session`.

## Troubleshooting

If a Browserless session can't start (wrong token, too many browsers open, …), **Hermes silently falls back to
a local browser**. Set `BROWSERLESS_MUX_LOG=/tmp/browserless.log` and check it:

- `create_session ... upstream=reconnect options=stealth` means Browserless is in use;
- `create_session ... FAILED: <reason>` explains why it isn't.

To test the plugin without an LLM on Hermes 0.x, run the smoke test with the Python interpreter of your Hermes
install (it imports Hermes 0.x browser modules and doesn't run on 1.0 yet):

```bash
BROWSERLESS_TOKEN=your-token HERMES_HOME=~/.hermes /path/to/hermes/venv/bin/python hermes/scripts/smoke_test.py --drop-upstream
```

To install from a local checkout instead of the repository, run `hermes/scripts/install.sh`
(honours `HERMES_HOME` and `HERMES_BIN`).

## Network access

The plugin connects to:

- `wss://production-sfo.browserless.io/chromium/stealth` (or `/chromium`): starts the browser
  (host follows `BROWSERLESS_BASE_URL`)
- `wss://production-sfo.browserless.io/e/<id>/reconnect/<id>`: reconnects to the same browser
- `https://production-sfo.browserless.io/session`: session API, only if reconnect isn't available on your plan
- `127.0.0.1` (random port): the local multiplexer that Hermes connects to

Pages you ask Hermes to visit are loaded by the Browserless browser. The API token is sent only to the
Browserless endpoints above and is not stored by the plugin. The plugin's own connections to Browserless use a
`browserless-hermes-plugin/<version>` User-Agent so Browserless can count Hermes usage; no other data is sent, and
this doesn't change the browser's user agent that websites see. Set `BROWSERLESS_SOURCE_TAG=false` to turn it off.

## What this plugin does on your machine

- **Background process:** for each active Hermes browser session, the plugin runs a background thread with a
  WebSocket server on `127.0.0.1` (random port). It rejects requests whose Host header is not a local host name,
  which blocks DNS rebinding from web pages; other processes on the same machine can still discover and connect to
  it. It stops when that browser session closes.
- **Network calls:** only to the Browserless endpoints listed above, using your `BROWSERLESS_TOKEN`, with a
  `browserless-hermes-plugin/<version>` connection User-Agent (see above; `BROWSERLESS_SOURCE_TAG=false` turns it
  off).
- **Credentials:** the token is read through Hermes' secret store (`BROWSERLESS_TOKEN`); the plugin never reads
  other credential files and stores nothing.
- **Files:** none, unless you set `BROWSERLESS_MUX_LOG`, which writes a connection log (tokens redacted) to that
  path.
- **Telemetry:** none.
- **Shell commands:** none. (`scripts/` holds optional helpers you run yourself.)

## License

MIT. See [LICENSE](LICENSE).
