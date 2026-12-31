# apps/quant-studio

**Follow [`docs/svelte-app-standard.md`](../../docs/svelte-app-standard.md)**, the shared conventions for
every SvelteKit app here.

Quant Studio makes a quantized copy of a model (int8, fp8, nvfp4, int4 and more) with the orchestrator's
`modelQuantization` step, for running the model locally. The product is the "Make a quantized copy" window on
civitai.com's model page (`src/components/QuantStudio/`), which calls this app's `/api` routes. This app's own
pages are closed: the server hook sends them to civitai.com.

## How it works

- **No data of its own.** A quant is the user's own orchestrator workflow, tagged `quant-studio` and
  `mv:<modelVersionId>`, with the names it shows in the workflow's metadata. My quants is those
  workflows. The database is used only to mint the user's orchestrator token, as in Training Studio.
- **The source is re-read on every call** from the main app's public `GET /api/v1/model-versions/<id>`,
  as the user. The browser sends only a version id and a format. Only a checkpoint whose primary file
  is a full-precision (fp32, fp16, bf16) safetensors file can be quantized; a version with no primary
  file is refused. Precision is the weights' own, from `GET /api/v1/model-files/<id>/tensor-metadata`, as the
  model page's button reads it, not the editable `metadata.fp`. A 401/403 from the version read is an error, not "not found".
- **Quantize check.** Before showing the flow and before a submit, the server asks the main app's
  `/api/v1/permissions/check` with `permission=Quantize`; a main app that doesn't answer `Quantize`
  yet is asked for `Download`. This is for a readable refusal.
- **Formats per model family** come from `@civitai/shared/quant-formats`, which the main app's window reads
  too. A price or an order for any other format answers 403.
- **Price** is one orchestrator `whatif` for the selected format. Nothing is precomputed. Workflows
  pay in Yellow or Blue Buzz.
- **Submit errors.** `POST /api/quants` answers 422 only when the orchestrator itself refused with a
  4xx, which charged nothing. Any other submit failure (no answer, a 5xx, an unreadable 2xx) answers
  502, because a paid workflow may have started; the main app holds that version and format for 15
  minutes (`isSubmitHeld` in `src/components/QuantStudio/my-quants.ts`) instead of offering a retry.
  A failed read of the source, before anything is submitted, answers 424.
- **Signals.** With `SIGNALS_ENDPOINT` set, each submit adds callbacks to the user's workflow-update
  signal. civitai.com connects the generation signals while the viewer has a quant running, and
  also refetches every 30 s until none is.
- **Lifetime.** My quants lists quants created in the last 30 days (`RETENTION_DAYS`). The file lives on
  the orchestrator's blob lifetime; one that is gone before then shows as Expired, with Re-create. A
  file the orchestrator blocked shows as Blocked, with no Re-create. A download goes through the blob
  refresh route, which renews the file's lifetime (not its place in the list); only a 404 from it
  means Expired. A download re-runs the source check, so a version the user can no longer download
  (or one taken down) takes its quants' downloads with it.
- **Share** calls the main app's `POST /api/v1/quants/share { workflowId }` and shows only when the
  `quantStudioShare` flag is on. Quants are private to their owner: civitai.com
  lists only the viewer's own, so a shared quant is not shown anywhere.
- **Flags** (`civitai-app` Flipt environment): `quantStudio` gates the app (absent: moderators only);
  `quantStudioShare` shows Share (absent: off for everyone). `quantStudioExclusions` stops new quants of the
  base models in the main app's `QUANT_EXCLUDED_BASE_MODELS` (absent: off); quants already made stay.

## The host seam and the web component

Flow code (`src/lib/components/*`) gets everything host-specific from `$lib/host` and reaches the
server only through `$lib/backend` (`createBackend(fetch)`), never `$app/*`, `$env/*` or form actions.
The shell passes the browser's `fetch`; the element passes the embedding page's `host.studioServer`,
which forwards the same `/api/*` routes to this server as the user. The browser never holds an
orchestrator token. The element's host contract is `element/host.ts`; `pnpm build:element` writes the
bundle to `static/element/`.

Copied from Training Studio until they move to a shared package: `src/lib/server/orchestrator-token.ts`
(with `redis-atomic.ts`), `main-app.ts` (the main-app origin check), `db.ts`, and the selector scoping
in `vite.element.config.ts`. Keep each in step with its original.

## Running it

`pnpm dev:quant-studio` serves the `/api` routes on http://localhost:5177 with the dev login (a stub moderator that skips the
Quantize check, token minting and the Share flag; set
`ORCHESTRATOR_MODE=dev` and `ORCHESTRATOR_ACCESS_TOKEN` to your own API key so the orchestrator and
main-app calls work). `QUANT_STUDIO_DEV_LOGIN=0` signs in through a local auth hub instead.

## Tests

Node-env vitest over the plain modules (project `app:quant-studio`): `pnpm --filter @civitai/quant-studio-app test`.
