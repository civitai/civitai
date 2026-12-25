# API key notice

Emails the owner of each listed API key that has been switched off (its `expiresAt` is in the past),
once per key. An owner with several listed keys gets one email naming all of them.

Everything a run reads and writes lives in one **run folder outside the repository** (the command
refuses a folder inside it). It never reads, prints or logs an API key's value.

## Run folder

| File           | Written by | What it is                                                                                                             |
| -------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------- |
| `keys.txt`     | you        | One ApiKey id per line. `<id>,no` drops the optional sentence for that key, `<id>,yes` keeps it. `#` starts a comment. |
| `text.json`    | you        | The wording: `{ "one": { "subject", "markdown" }, "many": { ... } }` (see below).                                      |
| `lookup.sql`   | `--sql`    | The read-only lookup for the listed ids.                                                                               |
| `lookup.json`  | you        | That lookup's result, from the `postgres-query` skill's `--json` output.                                               |
| `ledger.jsonl` | `--send`   | One `claim` line per email, written before it is sent, then `sent` or `failed`.                                        |
| `preview/`     | every run  | `<userId>.html` and `<userId>.txt`: exactly what each owner would get.                                                 |

`text.json`: `one` is used for an email naming one key, `many` for more. Placeholders: `{username}`,
`{keys}` (`"a"`, or `"a" and "b"`), `{count}` (`two`, `three`, ...) and `{date}`. Text between
`[[optional]]` and `[[/optional]]` is kept only when one of the email's keys carried the read-profile
scope (`TokenScope.UserRead`), unless `keys.txt` overrides it or the run passes `--sentence off`.
The username and key names are HTML-escaped in the HTML part.

## Steps

```bash
C="pnpm run tsscript scripts/api-key-notice/cli.ts"
$C --dir <run folder> --sql                       # writes lookup.sql, prints the query command
node .claude/skills/postgres-query/query.mjs --prod --json --file <run folder>/lookup.sql > <run folder>/lookup.json   # stop if the Target banner (stderr) says local
$C --dir <run folder> --date "December 15th"      # dry run: counts, tables, previews
$C --dir <run folder> --date "December 15th" --test-to <address> --send   # one copy of the first email
$C --dir <run folder> --date "December 15th" --send [--limit N]           # the real send
```

- **Dry run by default.** Nothing is sent and the ledger is not touched without `--send`. A real send
  needs `--date` too. Addresses are masked in all output.
- **Test copy.** `--test-to` sends one copy of the first planned email (`--user <id>` picks another)
  to the given address and leaves the ledger alone.
- **Skipped keys** are listed with the reason: not found, still active, not a `User` key, has a
  `clientId`, has a `workerDeviceId`, owner has no email, owner account deleted, already sent, or
  unclear.
- **Once per key.** A key in a `sent` claim is never emailed again; a later run for the same owner
  names only the new keys. A claim with no outcome (the process stopped mid-send) is listed as
  `unclear: may have been sent` and skipped until someone decides: to send it again, append
  `{"type":"failed","claimId":"<its claimId>","at":"<now>","error":"manual"}` to the ledger.
- **Stops on the first mail error.** That email is recorded as `failed` (free to retry) and nothing
  after it is sent. Sends are spaced by `NOTICE_MIN_INTERVAL_MS`.
- **One run at a time** per folder (a `.lock` file).
- **Mail settings** come from `EMAIL_HOST`, `EMAIL_PORT`, `EMAIL_SECURE`, `EMAIL_USER`, `EMAIL_PASS`
  and `EMAIL_FROM` in the environment (`@civitai/email`). It does not write the app's email send events
  or an in-app notification.
