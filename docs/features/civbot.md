# CivBot

**Status:** in progress (2026-12-22). This lands with the CivBot replacement PR (civitai/civitai#12534). The PR stays a draft until CivBot can publish models, post images, generate and train. It ships with the audience at Mods only, and launch is widening it and the Flipt flag `civbot`'s rules (see Audience).

CivBot is the site's own assistant: `<civitai-chat>` in the help menu and on `/support`. It answers from the knowledge store and acts on the site through tools that pages register. Moderators control it from the moderator app at `/civbot`.

## What moderators control

### Capabilities (`/civbot/capabilities`)

Five switches and the audience are stored as one JSON value in Postgres `KeyValue['civbot:capabilities']`. The schema, the parser and the tool map live in `packages/civitai-shared/src/civbot.ts`.

| Switch | When off |
|---|---|
| **CivBot** (the brake) | The token route refuses to mint for non-moderators, opening the chat shows "CivBot is off right now", and an open chat closes on its next refresh. Only an explicit `true` lets users in: a missing row, or any other value, keeps CivBot off for them until a moderator turns it on. Moderators are not affected. |
| **Posting images** | `start_post` and `fill_post_draft` are not offered, and calls to them are refused. |
| **Generation** | `open_generator` is not offered. Orchestrator `run_step` / `run_workflow` calls whose steps make media are refused. |
| **Training** | Orchestrator calls with a training step (`training`, `imageResourceTraining`) are refused. |
| **Publishing models** | No tools yet. |

A capability with no tools is shown to moderators as "No tools yet" and is never shown to users. A missing or unreadable capability counts as off.

How the switches are enforced:
- The chat (`src/components/Assistant/CivBotChat.tsx`) reads them through `system.getCivBotSettings`. That procedure has a 60s server cache, and the chat refetches it every 60s while open, so a change reaches open chats within about 2 minutes.
- Tools whose capability is off are filtered out of what the chat is given.
- CivBot's MCP route (`/api/assistant/mcp`) applies `civBotToolDecision` to every `run_step` / `run_workflow` call, pricing included, with the stored switches, and refuses them all while the user is outside the audience (below) or, for anyone but a moderator, while CivBot is off. Moderators are read from their account, not from the chat token.
- `beforeToolCall` refuses any call by the latest values, using `civBotToolDecision`. For orchestrator jobs it checks every step's type: a type on neither the training list nor the generation list runs only when both are on.
- The model is told which capabilities are off, so it says so instead of trying.
- The empty chat shows a strip of what CivBot can do, each capability on or off.
- **Moderators keep every capability.** For them, the strip marks an off one "off for users".

**What the switches are not:** a spend control. The chat's token carries `ai:write:budgeted`, so the user's consent and daily Buzz cap bound spend. Microphone transcription isn't covered by any switch.

Every save is a compare-and-set on the row, and keys a newer version stored are kept. Each save is audited in `ModActivity` (`CivBotSettings` / `civbot.settings.update`).

### Audience (`/civbot/capabilities`)

Who may use CivBot is decided by two things together: the Flipt flag `civbot`, and the audience moderators pick next to the brake.

`civbot` is a variant flag. Each rule serves the variant `on` to one segment, and the segment of the rule that matched a user is what the audience is checked against:

| Audience | Who gets CivBot |
|---|---|
| **Mods only** (the default, and what a missing or unknown value reads as) | Users whose matching rule is the `moderators` segment's |
| **Testers and mods** | The `moderators` or `testers` segment's |
| **Everyone the civbot flag is on for** | Not offered yet: it needs chat messages to be checked first. The page shows it disabled, the save refuses it, and a stored `everyone` reads as Testers and mods. |

So the flag's rules are expected to be, in order: `moderators`, then `testers`, then a segment every signed-in user matches. A choice takes effect only once the flag has a rule for its segment; the flag disabled, or no rule matching, keeps CivBot from everyone.

- **Moderators** (by their account) get CivBot whenever the flag is on for them, whatever the audience.
- A developer's `FLIPT_LOCAL_OVERRIDES=civbot=on` counts as a match for every audience.
- While `civbot` is still a boolean flag, which cannot say which segment matched, it keeps CivBot for moderator accounts it is on for and nobody else, whatever the audience. The audience applies once it is a variant flag.
- When Flipt cannot answer otherwise (unreachable, or the flag missing), nobody gets CivBot.

Where it is enforced, all through `src/server/services/assistant/civbot-access.ts`:
- The help menu: the `assistant` feature the page receives is set by `getFeatureFlagsAsync` (`isCivBotOpenTo`), from the cached settings; every synchronous read of it is off.
- The token route and the MCP route refuse a user outside the audience as if the flag were off (`civBotAccessRefusal`).
- An open chat: `system.getCivBotSettings` also answers whether the viewer is still in the audience, and the chat closes as it does for the brake on its next refresh.

The audience is saved like the switches, with the same compare-and-set, audit and `civbot.capabilities.edit` permission.

### Knowledge and personas (`/civbot/knowledge`, `/civbot/personas`)

The knowledge store is a Git repository of Markdown files: `documents/{id}.md` and `personas/{id}.md`, plus `personas/{id}/{host}.md` for a per-site prompt. Civitai's registry serves it as the `knowledge.civitai.com` namespace within about a minute of a commit to `main`. CivBot reads it from the browser: search, documents and personas.

The moderator app edits the repository through the GitHub API:
- Each save is one commit on `main`, made with the file's blob sha, so a file changed by someone else is caught instead of overwritten.
- Paths are built on the server from the file kind and an id matching `^[a-z0-9][a-z0-9-]*$`, never taken from the client.
- Documents need `civbot.knowledge.edit`. Personas and site prompts need `civbot.personas.edit`, because a persona is the system prompt of an agent that acts and spends.
- Removing a document is how moderators take it away from CivBot. Every file has a history, and "Restore this version" shows a diff before it commits, which is also the undo for a bad edit.
- After every save, a live check polls the registry until it serves the saved version: the same title, body, sites and link, or nothing after a delete. It then searches each site and reports where the document is found against where it should be.
- The front matter is written and read by `packages/civitai-shared/src/civbot.ts`, with JSON-quoted values as the existing files use. A file that doesn't parse, or breaks the store's rules, is flagged as invalid in the list.

Configuration (a deployment without it shows "not configured"). There is no staging copy of the store: wherever this is set, a save is a live edit.
- `CIVBOT_KNOWLEDGE_REPO`: the repository as `owner/name`.
- Auth, one of:
  - a GitHub App installed on that repository alone: `CIVBOT_KNOWLEDGE_GITHUB_APP_ID`, `CIVBOT_KNOWLEDGE_GITHUB_APP_PRIVATE_KEY`, `CIVBOT_KNOWLEDGE_GITHUB_INSTALLATION_ID`. It wins when both are set.
  - `CIVBOT_KNOWLEDGE_GITHUB_TOKEN`: a token that can write to the repository, such as a fine-grained token scoped to it, or `gh auth token` for a developer working locally.
- `CIVBOT_KNOWLEDGE_REGISTRY_URL`: optional; defaults to `https://registry-exp.civitai.com`.

**The store is not behind the flag.** Other chat apps already read it, so a save on these pages is a live edit from the day the page ships.

## The start screen

Before the first message, the chat shows "CivBot is an AI assistant, not a person. It can make mistakes." (`CIVBOT_AI_DISCLOSURE`), on the site and in the moderator test chat. It is shown while the open chat has no messages: a newly started chat, until a message is sent (`watchChatEmpty`, from the element's `chat-change` and `before-send` events).

## Getting around

- CivBot's instructions carry a map of the site's main pages (`CIVBOT_SITE_MAP` in `packages/civitai-shared/src/civbot.ts`) with the signed-in user's own paths filled in, such as their profile at `/user/<username>`.
- `go_to_page` refuses a path that matches none of the router's pages, so a guessed path comes back to CivBot as an error instead of sending the user to a 404.
- The chat panel's open state is kept for the tab, so a full page load reopens the chat on its conversation.
- CivBot's knowledge reads go through `/api/assistant/registry/subscribe` on the site's own origin, because the registry sends browsers no CORS headers. The relay forwards only reads of the knowledge namespace (`knowledgeReadParams`).

## Posting

Every posting tool except `list_my_generations`, which only reads, needs the Posting capability.
- `list_my_generations` (every page) lists the user's latest generations the way the generator's feed does (`orchestrator.queryGeneratedImages`), with only the outputs they can see, so CivBot can show them and post the picked ones.
- `start_post` (every page) opens the post editor with media made in the chat, or with a past generation by workflow id (`orchestrator.getGeneratedWorkflow`, formatted like the generator feed, so posts keep their prompt, resources and provenance). Only outputs the user can see are posted.
- `fill_post_draft` (post editor) sets the title only when there is none, unless the user asked for a new one (`replaceTitle`), writes an empty description, and adds tags. Tags the site refuses come back with the reason.
- `publish_post` (post editor) publishes in two steps:
  1. Called without a confirmation, it returns a summary (title, description, tags, media, images held for review) and a one-time code, and CivBot asks "Everything look good?".
  2. It publishes only with that code, in a later reply than the summary's: a new reply starts only when the user sends a message. A change to the draft voids the code.

  It publishes through the editor's own Publish button (`post-publish-handle.ts`): the same checks, given to CivBot as reasons when they fail, and the same call.

## Generation

CivBot's chat makes things through the site: its generations get the generator's prompt checks and each site's content rules. Web search and page fetching are off.
- The chat's orchestrator tools come from `/api/assistant/mcp` (`src/server/services/assistant/civbot-mcp.ts`). Lookups pass through to the orchestrator's MCP server; `web_search` and `fetch_page` are left out of the tool list and refused.
- A run (`run_step` / `run_workflow` with `whatif: false`) is submitted by the site: the generation switch and the user's mute status apply, the prompts get the generator's checks as CivBot's (`auditPassThroughPrompts`), the resources the steps name follow the App Blocks rule (`checkAppStepResources`: Civitai model versions the user may generate with, and PG-13 output on a base model that restricts mature content), and on civitai.com the workflow refuses mature content. The chat gets the workflow id back, or the refusal as the tool's error. When the submit's outcome is unknown (a timeout or a service error), the chat is told the run may already be queued, and looks for it before reporting a failure.
- A blocked prompt is recorded with CivBot as its origin, which the moderator app shows as "Written by CivBot for the user".
- In development, when the token route answers with the dev key (`CIVBOT_DEV_TOKEN`), the MCP route takes the user from the request's own session and sends the dev key to the orchestrator.
- The moderator test chat reaches the same route through `/civbot/test/mcp?site=…`, which calls the main app as the site the moderator picked.

## Adding a tool

A page registers a tool with `useSiteTool` (`src/components/Assistant/webmcp.ts`). The tool's `name` must be a key of `CIVBOT_TOOLS` in `packages/civitai-shared/src/civbot.ts`, which records the capability that gates it, or `null` for a read-only tool. A tool missing from that map fails typecheck.

## Access

The pages are reachable only once granted on `/admin` (`/civbot/*` page grants), along with the three permissions above. Until then only `moderator:admin` sees them.
