# Stopgaps

Code that ships to cover a gap until a proper fix lands, and must then be removed. Each piece of it
carries a `@stopgap: <slug>` comment (in Markdown, an HTML comment), and each slug has an entry here.
`no-untracked-stopgap` fails when a tag has no entry, when an entry tags no code, or when an entry
lacks either line below. Removing the stopgap means removing every tagged piece and its entry in the
same change; `git grep '@stopgap: <slug>'` finds them.

Write the removal condition in plain words: this repository is public, so name the change that
replaces the stopgap, not an internal ticket, and never list what the stopgap leaves uncovered.

## app-step-ecosystem-cap

App Blocks steps an app writes itself (pass-through, workflow and customComfy) are capped at PG-13
by their `ecosystem` field when it names an ecosystem that restricts mature generation, matched to
our ecosystem key by spelling.

**Remove when:** the orchestrator's published API spec names our ecosystem for each step input
schema.

**Replaced by:** validating each app-built step against that spec and applying
`capsGenerationOutput` to the ecosystem the matched schema names.
