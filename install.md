# Browserless MCP — Agent Installation Guide

This file is intended to be read by AI agents performing automated setup of the Browserless MCP server into an MCP client. For human-readable documentation, see [README.md](README.md). Per-client guides live at [docs.browserless.io/mcp/browserless-mcp-server/setup](https://docs.browserless.io/mcp/browserless-mcp-server/setup).

**Server URL:** `https://mcp.browserless.io/mcp` (Streamable HTTP only; the legacy SSE endpoints are gone).
**Auth:** OAuth sign-in with a Browserless account, or an API token.

- **OAuth (preferred when the client supports it):** add the server without a token and the client opens a browser window to sign in. OAuth is enabled on the hosted server with no extra configuration, and every client below supports it.
- **API token header:** `Authorization: Bearer <token>`. Use this when the client can't do OAuth.
- **API token query parameter:** `?token=<token>`, only for clients that accept nothing but a URL. The token may appear in logs.

**Token:** If you need one, ask the user to copy it from [browserless.io/account](https://browserless.io/account/). Prefer an environment variable or the client's secret prompt over pasting the token into chat or a config file, and never print or echo it.

---

## Claude (Claude.ai, Claude Desktop, Claude Code)

**One command for all three.** On a paid Claude plan with Claude Code 2.1.335 or later, this adds the server to the user's Claude account as a connector, so one sign-in covers Claude.ai, Claude Desktop, and Claude Code:

```bash
claude mcp add --web browserless https://mcp.browserless.io/mcp
```

On the claude.ai page it opens, the user signs in with their Browserless account. Then run `/reload-plugins` in any open Claude Code session. On Team and Enterprise plans, an Owner has to add the connector under **Organization settings → Connectors** first.

### Claude.ai and Claude Desktop

Claude Desktop does **not** load remote servers from `claude_desktop_config.json`, so don't write a `url` entry there. Both apps add remote servers as custom connectors, which the user adds in the app:

1. Go to **Customize → Connectors** and click **Add custom connector** (on Pro and Max, click **+ Add** first).
2. Enter a name (for example `Browserless`) and `https://mcp.browserless.io/mcp`, then click **Continue**.
3. Choose **Sign in now** to authorize with a Browserless account, then click **Add**.

### Claude Code

Add a project server to `.mcp.json` in the project root:

```json
{
  "mcpServers": {
    "browserless": {
      "type": "http",
      "url": "https://mcp.browserless.io/mcp",
      "headers": {
        "Authorization": "Bearer ${BROWSERLESS_TOKEN}"
      }
    }
  }
}
```

Claude Code expands `${BROWSERLESS_TOKEN}` from the user's shell. Have the user
set it there, not paste it into chat. The Browserless CLI reads the same variable,
so local Chrome sync needs no second token.

Alternatively, the user can run this locally (the shell expands the header):

```bash
claude mcp add --transport http browserless https://mcp.browserless.io/mcp --header "Authorization: Bearer ${BROWSERLESS_TOKEN}"
```

This defaults to local scope; add `--scope user` for all projects. Local and user
servers are stored in `~/.claude.json`, not Claude Code settings files. To sign in
with OAuth instead, leave out the header and run `/mcp` in Claude Code to authenticate.

With the Browserless CLI installed, `browserless init --agent claude-code` adds the
server at user scope with no token (the user signs in with OAuth through `/mcp`)
and installs the Browserless skill. It leaves an existing `browserless` entry untouched.

---

## Cursor

**Plugin (recommended).** In Cursor 3.13 or later, open **Cursor Settings → Plugins**, search for **Browserless**, click **Install**, then **Authenticate** and sign in with a Browserless account. The user can also run `/add-plugin browserless` in chat. It's listed on the [Cursor Marketplace](https://cursor.com/marketplace/browserless).

**Manual config.** On older Cursor builds, add to `~/.cursor/mcp.json` (every project) or `.cursor/mcp.json` (one project):

```json
{
  "mcpServers": {
    "browserless": {
      "url": "https://mcp.browserless.io/mcp",
      "headers": {
        "Authorization": "Bearer ${env:BROWSERLESS_TOKEN}"
      }
    }
  }
}
```

Cursor substitutes `${env:BROWSERLESS_TOKEN}` from the environment Cursor was launched in. To sign in with OAuth instead, drop the `headers` block. With Cursor closed (an open Cursor can save its config over the edit), `browserless init --agent cursor` from the Browserless CLI writes that OAuth entry (no token) to `~/.cursor/mcp.json` and installs the Browserless skill; Cursor prompts for sign-in on first use. It skips an existing `browserless` entry, so remove a token-based one first if the user wants OAuth.

---

## VS Code

Add to the user-level `mcp.json` (Command Palette → **MCP: Open User Configuration**) or `.vscode/mcp.json` in a workspace. Don't use `settings.json`: the old `"mcp"` block there is no longer documented.

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "browserless-token",
      "description": "Browserless API token",
      "password": true
    }
  ],
  "servers": {
    "browserless": {
      "type": "http",
      "url": "https://mcp.browserless.io/mcp",
      "headers": {
        "Authorization": "Bearer ${input:browserless-token}"
      }
    }
  }
}
```

The file uses a top-level `servers` key, not `mcpServers`. VS Code prompts for the token the first time the server starts and stores it securely. Copilot harness sessions don't receive servers that need `${input:...}` values; for those, drop the `inputs` and `headers` blocks and sign in with OAuth.

After writing, run **MCP: List Servers** to confirm `browserless` is running.

---

## Windsurf (Devin Desktop)

Windsurf is now Devin Desktop.

**Plugin (recommended).** Open **Customize → Marketplace → Plugins**, search for **Browserless**, and click **Install for me**. Devin Desktop then redirects to Browserless sign-in.

**Manual config.** Add to `~/.config/devin/mcp_config.json` (`%APPDATA%\devin\mcp_config.json` on Windows):

```json
{
  "mcpServers": {
    "browserless": {
      "url": "https://mcp.browserless.io/mcp",
      "transport": "http",
      "headers": {
        "Authorization": "Bearer <BROWSERLESS_TOKEN>"
      }
    }
  }
}
```

To sign in with OAuth instead, drop the `headers` block and authenticate from the Devin Local MCP view, or run `devin mcp login browserless`. Older Windsurf versions that still have Cascade use `serverUrl` in place of `url` and `transport`, in the file opened from Cascade's **⋯ → Open MCP config file**.

---

## Codex

OAuth:

```bash
codex mcp add browserless --url https://mcp.browserless.io/mcp
codex mcp login browserless
```

`browserless init --agent codex` from the Browserless CLI is an alternative to the first command: it adds the same OAuth entry (no token) and installs the Browserless skill, but skips an existing `browserless` entry, so remove a token-based one first. The user still signs in through Codex's prompt or `codex mcp login browserless`.

API token: add to `~/.codex/config.toml`, and have the user export `BROWSERLESS_TOKEN` in the shell that starts Codex:

```toml
[mcp_servers.browserless]
url = "https://mcp.browserless.io/mcp"
bearer_token_env_var = "BROWSERLESS_TOKEN"
```

`bearer_token_env_var` takes the variable's name, not the token. Run `codex mcp list` to confirm.

---

## Kiro

Add to `~/.kiro/settings/mcp.json` (every workspace) or `.kiro/settings/mcp.json` (one workspace):

```json
{
  "mcpServers": {
    "browserless": {
      "url": "https://mcp.browserless.io/mcp"
    }
  }
}
```

Kiro reloads servers on save and opens a browser window for Browserless sign-in. To use an API token instead, add `"headers": { "Authorization": "Bearer ${BROWSERLESS_TOKEN}" }` and have the user add `BROWSERLESS_TOKEN` to Kiro's **Mcp Approved Env Vars** setting, since Kiro only expands approved variables.

---

## Other clients

For ChatGPT, Gemini CLI, Zed, Amp, and other clients, follow the matching guide at [docs.browserless.io/mcp/browserless-mcp-server/setup](https://docs.browserless.io/mcp/browserless-mcp-server/setup). The read-only [Connector](https://docs.browserless.io/mcp/browserless-mcp-server/connector) (`https://mcp.browserless.io/mcp/connector`) is listed in the Claude and ChatGPT directories, but it has only five read-only tools; use the full server above for everything else.

---

## Profile import (CLI)

When running on the user's own machine with Node 24+, load the `profile-import`
skill for the complete recipe. Hosted agents without local browser access should
use `auth-profile` instead. Check `browserless_profiles` first to reuse a saved login.

```bash
npm install -g @browserless.io/cli
browserless profile terms
```

Show the disclaimer output verbatim and the proposed domain list, then wait for
an explicit yes before passing `--accept-terms`. With `BROWSERLESS_TOKEN` already
in the shell, upload only the consented site (and its identity-provider domains,
using additional `--only-domain` flags if needed):

```bash
browserless profile upload --browser chrome --profile Default --name <site> --only-domain <site> --accept-terms --json
```

Use the uploaded profile by passing `profile: "<site>"` to the MCP tools. Preserve
the same consented domain filters on retries and refreshes; follow the skill for
Keychain prompts, bounded recovery and authentication reporting.

---

## Verification

After installing, call the `browserless_smartscraper` tool with:

```json
{
  "url": "https://example.com",
  "formats": ["markdown"]
}
```

A successful response returns the page content in markdown. If you get an auth error, the token is wrong or was not passed correctly, or the OAuth sign-in didn't finish. If you get a connection error, check the URL and that the client uses its HTTP transport, not SSE.
