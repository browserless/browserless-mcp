# skill-tool

## Sub-features

- `{ id }› loads one skill from `src/skills/*.md›. `{ site }› lists site recipes.

## How to get to it (user POV)

The agent calls `browserless_skill› mid-task.

## Driving it with mcp-stdio.mjs

Call it with `{"id":"screenshots"}›. The text content must start with
`--- SKILL: screenshots›. Called with `{}›, it must return `isError› with the
"Provide either id or site" validation message.

## Gotchas

- `site› lookups may reach the network. `id› loads from the build.
