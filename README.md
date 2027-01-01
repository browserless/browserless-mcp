# Browserless MCP Server

[![MCP Badge](https://lobehub.com/badge/mcp/browserless-browserless-mcp?style=for-the-badge)](https://lobehub.com/mcp/browserless-browserless-mcp)

Official Browserless MCP server. Cloud browsers for AI agents: scrape, search, crawl and map sites, export pages as PDF, HTML or screenshots, run Puppeteer code, and drive a multi-step browser agent. Hosted at https://mcp.browserless.io/mcp with OAuth or an API token.

Part of **[Browserless](https://www.browserless.io/?utm_source=github&utm_medium=referral&utm_campaign=browserless-mcp&utm_content=top-banner)**: real browsers for AI agents and automation, in our cloud or yours.

**[Get a free API key](https://www.browserless.io/signup/email?plan=free&utm_source=github&utm_medium=referral&utm_campaign=browserless-mcp&utm_content=cta-api-key)** · **[Docs](https://docs.browserless.io/mcp/overview?utm_source=github&utm_medium=referral&utm_campaign=browserless-mcp&utm_content=cta-docs)** · **[Setup guides for each client](https://docs.browserless.io/mcp/browserless-mcp-server/setup?utm_source=github&utm_medium=referral&utm_campaign=browserless-mcp&utm_content=quickstart)**

## Quick start

1. Get an API token at [browserless.io](https://www.browserless.io/signup/email?plan=free&utm_source=github&utm_medium=referral&utm_campaign=browserless-mcp&utm_content=cta-api-key). There's a free tier.
2. Point your MCP client at the hosted server. Most clients use this shape; VS Code and some others use a different key, so check [Clients](#clients) for yours:

   ```json
   {
     "mcpServers": {
       "browserless": {
         "url": "https://mcp.browserless.io/mcp?token=your-token-here"
       }
     }
   }
   ```

3. Ask your agent to search the web, scrape a page or complete a task in a browser.

There's nothing to install. Installing through an AI agent? See [install.md](install.md) for agent-readable setup instructions.

<details>
<summary><b>Authentication, regional endpoints and API URL overrides</b></summary>

The server is hosted at `https://mcp.browserless.io/mcp`. Authenticate via headers (preferred) or a `?token=` query parameter. An API key the Browserless API reports as invalid is refused with HTTP 401 when the session opens; if the API cannot be reached in time, the session opens and tool calls report the key error instead.

**Using headers** (recommended for clients that support them):

```json
{
  "mcpServers": {
    "browserless": {
      "url": "https://mcp.browserless.io/mcp",
      "headers": {
        "Authorization": "Bearer your-token-here"
      }
    }
  }
}
```

**Using URL query parameters** (for clients like Claude.ai custom connectors that only accept a URL):

```text
https://mcp.browserless.io/mcp?token=your-token-here
```

To connect to a specific Browserless regional endpoint, add the `x-browserless-api-url` header or the `browserlessUrl` query parameter:

```json
{
  "mcpServers": {
    "browserless": {
      "url": "https://mcp.browserless.io/mcp",
      "headers": {
        "Authorization": "Bearer your-token-here",
        "x-browserless-api-url": "https://production-lon.browserless.io"
      }
    }
  }
}
```

```text
https://mcp.browserless.io/mcp?token=your-token-here&browserlessUrl=https://production-lon.browserless.io
```

When both headers and query parameters are present, headers take precedence.

API URL overrides are limited to `browserless.io`, its subdomains, the configured `BROWSERLESS_API_URL` origin (same scheme, hostname, and port), and hosts listed in `MCP_ALLOWED_API_URL_HOSTS`. Overrides for `browserless.io` and its subdomains must use `https://`, because the API token travels with each request; the configured origin is exempt. Paths are allowed, but credentials, query strings, and fragments (including bare `?` or `#`) are not. Without an override, the operator-configured URL is used unchanged.

</details>

## Clients

The [setup guides](https://docs.browserless.io/mcp/browserless-mcp-server/setup?utm_source=github&utm_medium=referral&utm_campaign=browserless-mcp&utm_content=quickstart) cover [Claude](https://docs.browserless.io/mcp/clients/claude?utm_source=github&utm_medium=referral&utm_campaign=browserless-mcp&utm_content=clients), [ChatGPT](https://docs.browserless.io/mcp/clients/chatgpt?utm_source=github&utm_medium=referral&utm_campaign=browserless-mcp&utm_content=clients), [Cursor](https://docs.browserless.io/mcp/clients/cursor?utm_source=github&utm_medium=referral&utm_campaign=browserless-mcp&utm_content=clients), [VS Code](https://docs.browserless.io/mcp/clients/vscode?utm_source=github&utm_medium=referral&utm_campaign=browserless-mcp&utm_content=clients), [Codex](https://docs.browserless.io/mcp/clients/codex?utm_source=github&utm_medium=referral&utm_campaign=browserless-mcp&utm_content=clients), [Gemini CLI](https://docs.browserless.io/mcp/clients/gemini-cli?utm_source=github&utm_medium=referral&utm_campaign=browserless-mcp&utm_content=clients), [Windsurf](https://docs.browserless.io/mcp/clients/windsurf?utm_source=github&utm_medium=referral&utm_campaign=browserless-mcp&utm_content=clients), [Zed](https://docs.browserless.io/mcp/clients/zed?utm_source=github&utm_medium=referral&utm_campaign=browserless-mcp&utm_content=clients) and more. Config for the most common ones:

<details>
<summary><b>Claude Desktop</b></summary>

Add to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "browserless": {
      "url": "https://mcp.browserless.io/mcp?token=your-token-here"
    }
  }
}
```

</details>
<details>
<summary><b>Cursor</b></summary>

Add to your Cursor MCP settings:

```json
{
  "mcpServers": {
    "browserless": {
      "url": "https://mcp.browserless.io/mcp?token=your-token-here"
    }
  }
}
```

</details>
<details>
<summary><b>VS Code</b></summary>

Add to your VS Code settings (`settings.json`):

```json
{
  "mcp": {
    "servers": {
      "browserless": {
        "url": "https://mcp.browserless.io/mcp",
        "headers": {
          "Authorization": "Bearer your-token-here"
        }
      }
    }
  }
}
```

</details>
<details>
<summary><b>Windsurf</b></summary>

Add to your Windsurf MCP configuration:

```json
{
  "mcpServers": {
    "browserless": {
      "url": "https://mcp.browserless.io/mcp?token=your-token-here"
    }
  }
}
```

</details>
<details>
<summary><b>OpenClaw</b></summary>

Install the Browserless plugin from
[ClawHub](https://clawhub.ai/browserless/plugins/clawhub), then sign in to
Browserless from the plugin's page in the OpenClaw Control UI
(**Accounts → Sign in**):

```bash
openclaw plugins install clawhub:@browserless/clawhub
```

Task skills for web scraping, browser automation and site audits are also on
[ClawHub](https://clawhub.ai/browserless). See
[openclaw/README.md](openclaw/README.md) for API-token setup.

</details>

## Tools

| Tool                             | What it does                                                                                                                             |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **Scrape and search**            |                                                                                                                                          |
| `browserless_smartscraper`       | Scrape a page as markdown, HTML, or AI-extracted JSON and summaries                                                                      |
| `browserless_read_page`          | Read one page as text, HTML, links or elements (compliant connector only)                                                                |
| `browserless_search`             | Search the web, news or images, and optionally scrape each result                                                                        |
| `browserless_map`                | List a site's URLs from its sitemap and start page                                                                                       |
| `browserless_crawl`              | Crawl a site and scrape every page it finds                                                                                              |
| `browserless_export`             | Fetch a page in its native format (HTML, PDF, image and so on)                                                                           |
| `browserless_pdf`                | Save a page as a PDF (letter or A4, portrait or landscape)                                                                               |
| `browserless_screenshot`         | Take a screenshot of a page (desktop or mobile, visible area or full page)                                                               |
| `browserless_performance`        | Run a Lighthouse audit                                                                                                                   |
| `browserless_performance_result` | Read an existing Lighthouse audit again without rerunning it                                                                             |
| `browserless_function`           | Run your own Puppeteer code in the Browserless cloud                                                                                     |
| **Browser agent**                |                                                                                                                                          |
| `browserless_agent`              | Drive a browser step by step: click, type, scroll, screenshot, solve CAPTCHAs, upload and download files                                 |
| `browserless_skill`              | Load a recipe for tricky pages (shadow DOM, cookie banners, modals, CAPTCHAs and more)                                                   |
| `browserless_profiles`           | List saved sign-in profiles to reuse logged-in state                                                                                     |
| `browserless_live_url`           | Create, inspect or close a live viewer link for a running browser                                                                        |
| `browserless_create_live_url`    | Create a live viewer and show it inline in MCP Apps clients (HTTP only)                                                                  |
| `browserless_stage_file`         | Stage a file for the agent to upload (HTTP only, needs [trusted file hosts](docs/connection.md#native-file-staging-disabled-by-default)) |
| `browserless_link_connect`       | Check, connect or disconnect your Stripe Link wallet                                                                                     |
| `browserless_link_checkout`      | Pay with Stripe Link in the agent's open browser session, after you approve in Link                                                      |
| **Account and debugging**        |                                                                                                                                          |
| `browserless_account`            | Plan, unit balance, billing period and API key names                                                                                     |
| `browserless_usage`              | Requests, errors, timeouts, concurrency and units used                                                                                   |
| `browserless_sessions`           | Active and persistent sessions, recordings and replays                                                                                   |
| `browserless_agent_runs`         | Recent hosted agent runs                                                                                                                 |
| `browserless_logs`               | Browserless's record of recent requests, for diagnosing failures                                                                         |
| `browserless_show`               | Display a prepared replay, media gallery or run timeline                                                                                 |
| `browserless_feedback`           | Send a bug report or feature request to the Browserless team                                                                             |

Full descriptions are in [docs/tools.md](docs/tools.md).

> [!NOTE]
> `browserless_feedback` files a support ticket as soon as it runs. The server doesn't ask for approval itself, so keep it on ask-every-time in your client. See [Feedback approval](docs/tools.md#feedback-approval).

## Inline views

MCP Apps clients can render results in the conversation instead of as text, on the full hosted surface. See [docs/mcp-apps.md](docs/mcp-apps.md) for each view:

- Session replay with a player and timeline
- Request-log explorer with filters
- Hosted agent run timeline
- Account usage and active sessions
- Lighthouse scorecard
- Human handoff, so a person can finish a step (such as a verification code) in the live browser
- Agent screenshots and recordings

Live viewer links for a running browser are covered in [docs/live-urls.md](docs/live-urls.md).

## Browser agent options

`browserless_agent` ships with built-in skills for tricky page mechanics, a datacenter or residential proxy option, and OS and device personas. See [docs/browser-agent.md](docs/browser-agent.md).

## Self-hosting

You can run the server yourself, for example to pin a version, keep traffic on your own network, or point it at a self-hosted Browserless instance. It only relays tool calls: the browser work still runs on Browserless Cloud or on the instance you set in `BROWSERLESS_API_URL`. The published npm package needs Node.js 24 or later.

**stdio with npx.** Local MCP clients can start the server as a subprocess. Most take an entry in this shape:

```json
{
  "mcpServers": {
    "browserless": {
      "command": "npx",
      "args": ["-y", "@browserless.io/mcp@1.58.0"],
      "env": {
        "BROWSERLESS_TOKEN": "your-token"
      }
    }
  }
}
```

Over stdio, downloads and PDFs are saved as local files.

**HTTP with npx.** To serve Streamable HTTP for one or more clients:

```bash
TRANSPORT=httpStream PORT=8940 MCP_BASE_URL=http://127.0.0.1:8940 \
  npx -y @browserless.io/mcp@1.58.0
```

The server listens on every network interface, not only loopback, so anyone who can reach port 8940 and holds a valid token can use it. Run it on a trusted network or block the port with a host firewall. For local-only use, the Docker example below publishes the port on `127.0.0.1` only.

**HTTP with Docker.** Clone this repo and build the image:

```bash
docker build -f docker/Dockerfile -t browserless-mcp .

docker run -d --name browserless-mcp -p 127.0.0.1:8940:8080 \
  -e MCP_BASE_URL=http://127.0.0.1:8940 \
  -e BROWSERLESS_API_URL=https://your-browserless-instance.example.com \
  browserless-mcp
```

Then point your MCP client at `http://127.0.0.1:8940/mcp` with the same header or query-parameter auth as above. Over HTTP, each client sends its own token and the server forwards it to Browserless; it doesn't fall back to `BROWSERLESS_TOKEN`. OAuth is off on self-hosted servers.

> [!IMPORTANT]
> Set `MCP_BASE_URL` whenever you serve HTTP. It defaults to `https://mcp.browserless.io`, and the server builds download, PDF and media links from it, so without it your client gets links to the hosted server that don't work. Use the address your clients reach this server at: `https://`, or plain `http://` on `localhost`, `127.0.0.1` or `[::1]`. With `docker run`, that's the port you publish on the host, not the container's port 8080.

**With open-source Browserless.** Open-source [Browserless](https://github.com/browserless/browserless) v2.67.0 and later serves the agent WebSocket this server needs at `/chromium/agent`. Start it with a `TIMEOUT` of several minutes; the 30-second default ends agent sessions between tool calls. [Self-host the MCP server with open-source Browserless](https://docs.browserless.io/mcp/browserless-mcp-server/self-host-open-source?utm_source=github&utm_medium=referral&utm_campaign=browserless-mcp&utm_content=self-hosting) walks through running it with this server, client setup and a smoke test.

On open source, the server reads `GET /chromium/agent/capabilities`, sees that Cloud and Enterprise session options are unavailable, and adapts:

- It lists only the tools open source can serve: `browserless_agent`, `browserless_skill`, `browserless_function`, `browserless_pdf`, `browserless_performance`, `browserless_performance_result`, `browserless_show` and `browserless_view_data`.
- `browserless_agent` offers 32 basic methods, with a shorter description that ends in a `## Command parameters` list. Methods such as `solve` and `liveURL` return `UNKNOWN_METHOD`.
- `browserless_skill` offers `modals`, `dynamic-content` and `tabs`.
- Options such as `proxy`, `profile`, `record`, `os`, `emulationOs` and `humanlike: true` are refused before a browser starts.
- The account tools (`browserless_account`, `_usage`, `_sessions` and `_logs`) are hidden, because they call the account API at `BROWSERLESS_API_SERVER`, which doesn't know a self-hosted token.

If the server can't read the capabilities endpoint, for example because Browserless is unreachable or the token is wrong, it keeps the full tool list. Seeing the account tools against an open-source instance means discovery failed.

<details>
<summary><b>Environment variables</b></summary>

| Variable                    | Required          | Default                                              | Description                                                                                                                                                                                                                                                               |
| --------------------------- | ----------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BROWSERLESS_TOKEN`         | stdio only        | —                                                    | Your Browserless API token, or the `TOKEN` of a self-hosted instance. Over HTTP, clients send their own token instead                                                                                                                                                     |
| `BROWSERLESS_API_URL`       | No                | `https://production-sfo.browserless.io`              | Browserless instance that runs the browsers (set it for self-hosted Browserless)                                                                                                                                                                                          |
| `MCP_BASE_URL`              | When serving HTTP | `https://mcp.browserless.io`                         | Public origin of this server. Download, PDF and media links use it, so set it whenever you self-host over HTTP, or those links point at the hosted server                                                                                                                 |
| `BROWSERLESS_PUBLIC_URL`    | No                | —                                                    | Public origin for live viewer links when clients reach Browserless at a different address than this server does. Open-source Browserless has no live viewer                                                                                                               |
| `MCP_ALLOWED_API_URL_HOSTS` | No                | —                                                    | Comma-separated hosts allowed for client-supplied API URL overrides, in addition to Browserless and the configured API origin                                                                                                                                             |
| `BROWSERLESS_API_SERVER`    | No                | `https://api.browserless.io`                         | Account API host — backs `browserless_account`, `_usage`, `_sessions` and `_logs`. A different host from `BROWSERLESS_API_URL`, which is a browser runtime. Trusted: replay downloads fetch the signed link this API returns, so point it only at an endpoint you operate |
| `TRANSPORT`                 | No                | `stdio` (`httpStream` in the Docker image)           | Transport type: `stdio` or `httpStream`                                                                                                                                                                                                                                   |
| `PORT`                      | No                | `8080`                                               | HTTP server port (only for `httpStream` transport)                                                                                                                                                                                                                        |
| `BROWSERLESS_TIMEOUT`       | No                | `30000`                                              | Request timeout in milliseconds. When unset, `browserless_smartscraper` uses `120000`; set your MCP client's own request timeout above that, since many stop at 60 seconds                                                                                                |
| `BROWSERLESS_MAX_RETRIES`   | No                | `3`                                                  | Max retry attempts for failed requests                                                                                                                                                                                                                                    |
| `BROWSERLESS_CACHE_TTL`     | No                | `60000`                                              | Cache TTL in milliseconds (0 to disable)                                                                                                                                                                                                                                  |
| `BROWSERLESS_DOWNLOAD_DIR`  | No                | `browserless-mcp-downloads` in the OS temp directory | Where the server saves downloaded files, and PDFs over stdio. Over HTTP, PDF and media links are served from `browserless-mcp-previews` in the OS temp directory, which this setting doesn't move.                                                                        |
| `BROWSERLESS_UPLOAD_DIRS`   | No                | —                                                    | Extra directories, separated by the OS path delimiter (`:` or `;`), that stdio clients may upload local files from. The download directory is always allowed                                                                                                              |
| `MCP_COMPLIANCE_MODE`       | No                | unset (full surface)                                 | Serve the reduced, directory-compliant surface. Fails closed: any set value except `false`/`0`/`no`/`off` enables it                                                                                                                                                      |

</details>

To export metrics and logs over OpenTelemetry, see [docs/operations.md](docs/operations.md).

## More

- [Connection details](docs/connection.md): migrating from the legacy SSE endpoints, saving binary results without loading them into the model, and native file staging.

<details>
<summary><b>MCP resources and prompts</b></summary>

| Resource URI                     | Description                                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `browserless://api-docs`         | Smart scraper API documentation                                                                                           |
| `browserless://status`           | Live service health status                                                                                                |
| `ui://browserless/view/v15.html` | Bundled replay, media, handoff, account usage, active sessions, request logs, and hosted run timeline (full surface only) |

The previous `ui://browserless/view/v1.html` through `ui://browserless/view/v14.html`
resources remain readable as aliases of the current widget. Newly discovered
tools advertise v15 so hosts discover the hosted run timeline.

**Prompts**

| Prompt            | Description                                 |
| ----------------- | ------------------------------------------- |
| `scrape-url`      | Scrape a webpage and summarize its content  |
| `extract-content` | Extract specific information from a webpage |

</details>

## Development

```bash
npm install
npm run build
npm test
npm run coverage
```

### Tests

The test suite uses [Mocha](https://mochajs.org/) with [Chai](https://www.chaijs.com/) and [Sinon](https://sinonjs.org/). Specs live alongside the code in `test/` (`test/lib/`, `test/tools/`, `test/prompts/`, `test/resources/`, `test/integration/`) and run against the compiled output in `build/`.

- `npm test` — compiles TypeScript and runs every `*.spec.js` under `build/test/`. No external services or `BROWSERLESS_TOKEN` are required; the API client is stubbed.
- `npm run coverage` — runs the suite under [c8](https://github.com/bcoe/c8) with the thresholds configured in `package.json` (lines ≥ 80%, branches ≥ 70%, functions ≥ 80%).

Tests run automatically on every pull request via the [Test workflow](.github/workflows/test.yml) on Node 24.x and 26.x. Development and publishing use Node 26 from `.nvmrc`; with nvm, run `nvm install` and `nvm use`. PRs must keep the suite green before they can merge.

The published package retains its Node.js >=24 engine requirement; Node 22 is not supported. Use an LTS release (24 or 26). Docker uses a digest-pinned Node 26 Trixie image, with weekly Dependabot digest updates and Node-major upgrades excluded. Official Linux Node 26 binaries require `libatomic`; the image includes `libatomic1`. Container publishing targets Linux amd64 and arm64.

## More from Browserless

- [`browserless`](https://github.com/browserless/browserless): headless browsers for Puppeteer and Playwright, in Docker or our cloud.
- [`browserless-cli`](https://github.com/browserless/browserless-cli): manage profiles, sessions and the browser agent from your terminal.
- [`bap-py`](https://github.com/browserless/bap-py): Python client for the Browser Automation Protocol (BAP).
- Plugins: [Claude Code](https://github.com/browserless/claude-plugin), [Cursor](https://github.com/browserless/cursor-mcp-plugin), [Gemini CLI](https://github.com/browserless/gemini-extension), [n8n](https://github.com/browserless/n8n-nodes-browserless-api), [Dify](https://github.com/browserless/dify-plugin).
- Framework examples: [LangChain](https://github.com/browserless/browserless-langchain), [LlamaIndex](https://github.com/browserless/browserless-llamaindex), [Agno](https://github.com/browserless/browserless-agno), [Mastra](https://github.com/browserless/mastra-cookbook).
- [All repositories](https://github.com/browserless)

[YouTube](https://www.youtube.com/@browserless) · [Blog](https://www.browserless.io/blog?utm_source=github&utm_medium=referral&utm_campaign=browserless-mcp&utm_content=footer) · [Changelog](https://www.browserless.io/changelog?utm_source=github&utm_medium=referral&utm_campaign=browserless-mcp&utm_content=footer) · [Status](https://status.browserless.io/) · [X](https://x.com/browserless) · [LinkedIn](https://www.linkedin.com/company/browserless)

## License

SSPL-1.0
