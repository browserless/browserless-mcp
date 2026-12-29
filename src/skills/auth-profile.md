# Authenticated Profiles

A **profile** is a server-side bundle of cookies, localStorage, and IndexedDB
captured from a live agent session and replayed on future sessions that connect
with `profile=<name>`. Use it whenever a task needs the browser to start
already signed in.

## Recipe — reusing an existing profile

Call `browserless_profiles` with `site` before creating a profile. If several fit, match the account in the name first. Ask the user if the names do not settle it and the choice matters. Then prefer a profile last seen signed in, then the newest saved.

The dates are hints. Sites that keep their login only in page storage are not listed, so check without `site` before creating a profile. Opening a profile is the only way to check whether it still signs in: pass its name as `profile`. If your pick opens signed out, try one other profile for the same account before asking for a new login.

Set `keepSessionAlive: true` on the initial existing-profile call so the browser
stays open for the required next-batch saved-login report.

After the first batch that loads a page on the site — whether you read it with
`snapshot`, `text`, `evaluate`, or `screenshot` — send
`reportProfileAuthentication` as the first command of the next batch, before any login actions;
the rest of that batch can continue the task, but not with `close`
(params: `checkpointId` = `"<host>:first-page"`, `outcome`, `newLoginActivity: false`).
If login activity already occurred on this site, use `newLoginActivity: true` instead.
It defaults to the last active-tab snapshot, so if you have not taken one yet,
end that first page-load batch with `snapshot`. If you used `snapshot { targetId }`
to peek at another tab, repeat that `targetId` in the report.
`authenticated` only if a signed-in element is visible; `login_required` if you
see a sign-in form or wall, or a Log in or Sign in link with no signed-in
element; `challenge` for a captcha or verification wall;
otherwise `unknown`. If the saved login turns out to be dead and you log in
again, load `autonomous-login` and let it report with `newLoginActivity: true`.
Pass `sessionId` on every follow-up call, including reports and `close`;
the session handle retains the profile, so repeating `profile` is optional.

**Save the login back.** When a result says "Saved login works", send the given `saveProfile` command with the same name before `close`, without asking again. Do this even if the saved login worked from the start. Skip it if the user asked you not to change the profile or the browser is now signed in to a different account. Without that message, do not save over the profile unless the user asks.

## Recipe — creating a profile

1. **Open a creation session.** Call `browserless_agent` with a top-level
   `createProfile` object — do NOT pass `profile` (the two are mutually
   exclusive). The MCP tool calls `POST /profile` for you, attaches the WS
   to the creation session, and gives you a non-headless browser with a
   10-minute keepalive:
   ```json
   {
     "createProfile": { "name": "github" },
     "commands": [
       { "method": "goto", "params": { "url": "https://github.com/login" } }
     ]
   }
   ```
2. **Drive the auth flow like a normal task.** Type credentials (use values
   the user supplied — never invent them), submit, and handle any
   MFA/CAPTCHA step. If a CAPTCHA appears, load the `captchas` skill and
   run `solve`.
3. **Verify you are actually signed in before saving.** Re-snapshot and
   confirm at least one of:
   - an authenticated-only element (account menu, "Sign out" link, avatar)
   - the URL is the post-login destination (not `/login`, `/signin`, or an
     error path)
   - a known auth cookie name appears in `document.cookie`
     If none of these hold, do NOT save — a logged-out profile is worse than
     no profile.
4. **Call `saveProfile`** as the next command (JSON-RPC, no `Browserless.`
   prefix):
   ```json
   { "method": "saveProfile", "params": { "name": "github" } }
   ```
   Pass the same `name` you opened the session with. If a profile with that
   name already exists in your account, `saveProfile` refuses to replace it
   by default (`ok: false`) and leaves the saved login unchanged. Saving over a
   profile from a session that did not open it replaces the whole profile.
   Use a different name for a different account. To replace the saved login,
   first confirm that this session is signed in to the intended site and
   account and that replacement is intended. **Replacement cannot be undone.**
   Only then retry in the same session with:
   ```json
   {
     "method": "saveProfile",
     "params": { "name": "github", "overwrite": true }
   }
   ```
   Only the exact boolean `true` permits replacement; omitted, `false`,
   `"true"`, or `1` does not. Replacement keeps the same `profileId` and
   capture settings and returns `ok: true`. A new name still creates a profile.
   Use `saveProfile` with `overwrite: true` for this retry, not a
   `refreshProfile` agent command. Creation sessions, uploads, renames, and
   autologin creation still reject duplicate names.
5. **Inspect the result.** A successful save returns:

   ```json
   {
     "ok": true,
     "profileId": "...",
     "name": "github",
     "cookieCount": 12,
     "originCount": 3,
     "skippedOriginsCount": 0,
     "skippedIdbDatabasesCount": 0,
     "skippedIdbStoresCount": 0
   }
   ```

   - `cookieCount === 0` is a red flag — the site likely uses session-only
     cookies or storage you can't capture. Tell the user.
   - Any non-zero `skipped*` count means partial capture — surface it.

6. **Close** the session. Tell the user the profile name and how to use it
   ("future calls can pass `profile: \"github\"`"). Do not echo cookie
   values or any captured state.

## Recipe — syncing a local browser profile (CLI)

When running on the user's own machine, prefer importing their already-signed-in
local browser over logging in again. Load `profile-import` and follow its
consent-gated CLI recipe. Hosted agents without local browser access must use
the creation recipe instead. After upload, follow the reuse recipe above:
pass `profile`, inspect the first snapshot, then `reportProfileAuthentication`.
