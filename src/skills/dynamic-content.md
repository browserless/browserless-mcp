# Waiting for Dynamic Content

`wait*` timed out or page loads async content. Wait for signal work is done, not arbitrary delay.

## Decision tree

| Situation                      | Use                                        |
| ------------------------------ | ------------------------------------------ |
| Know API endpoint              | `waitForResponse { url, statuses: [200] }` |
| Know CSS selector appears      | `waitForSelector { selector, timeout }`    |
| Page navigates                 | `waitForNavigation { timeout }`            |
| Nothing specific (last resort) | `waitForTimeout { time: 3000 }`            |

`waitForResponse` most reliable — fires on network event. Prefer when URL pattern known.

## Patterns

**Search results:**

```json
{
  "commands": [
    { "method": "type", "params": { "selector": "input#q", "text": "query" } },
    { "method": "click", "params": { "selector": "button#search" } },
    {
      "method": "waitForResponse",
      "params": { "url": "*api/search*", "statuses": [200] }
    },
    { "method": "snapshot" }
  ]
}
```

**Form with redirect:**

```json
{
  "commands": [
    { "method": "click", "params": { "selector": "button#submit" } },
    { "method": "waitForNavigation", "params": { "timeout": 10000 } },
    { "method": "snapshot" }
  ]
}
```

**Lazy modal:**

```json
{
  "commands": [
    { "method": "click", "params": { "selector": "button#open" } },
    {
      "method": "waitForSelector",
      "params": { "selector": "[role='dialog']", "timeout": 5000 }
    },
    { "method": "snapshot" }
  ]
}
```

<!-- compliant-omit -->

**Lazy-loaded lists that append items on page scroll:**

Open with `goto` and `snapshot` in a `keepSessionAlive: true` call. Ground a repeated item selector in the snapshot, or read `html` once if the snapshot doesn't show one. Reuse the `sessionId`.

When there's no reliable load signal, send four scroll-and-wait pairs (`scroll { direction: "down" }` then `waitForTimeout { time: 1000 }`) in one call. End the batch with a read-only `evaluate { content }` that counts matches, e.g. `(() => document.querySelectorAll('GROUNDED_ITEM_SELECTOR').length)()`. Repeat as the count grows. Skip per-scroll snapshots and position checks, and don't navigate again.

If the count stops growing, run one confirmation call with two more scroll-and-wait pairs and count with the same selector. Resume loading if the count grows. Report the count as the total only if it stays unchanged and you've reached the end; an unchanged count mid-page isn't evidence of completion.

<!-- /compliant-omit -->

## When timeout occurs

1. **Re-snapshot** — content may already be there (wrong wait condition)
2. **Widen pattern** — `*api/search*` matches more than exact URL
3. **Switch wait type** — if `waitForResponse` fails, try `waitForSelector` for rendered output
4. **Last resort:** `waitForTimeout { time: 3000 }`

## Avoid

<!-- compliant-omit -->

- `evaluate` with setTimeout/Promise (returns before timer completes)

<!-- /compliant-omit -->

- Back-to-back `waitForTimeout` commands with no action between them (use specific wait methods)
- Tight snapshot loop without wait (burns tokens, races page)
