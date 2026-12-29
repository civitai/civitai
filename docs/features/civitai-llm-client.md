# Civitai LLM Client

OpenAI-compatible chat completions client targeting Civitai's Orchestrator (`POST /v1/chat/completions`). Lets the application call Civitai-hosted LLMs (Qwen3 and future additions) with the same call shape used for OpenRouter, while keeping non-Civitai-hosted models (`openai/*`, `anthropic/*`, etc.) on OpenRouter via a model-prefix dispatcher.

## What It Provides

- **OpenAI-compatible chat completions** against the Orchestrator endpoint.
- **`getJsonCompletion<T>`** — schema-typed JSON output with built-in parse fallbacks.
- **Prefix-based routing** — `urn:air:*` and `civitai/*` models route to this client; everything else stays on OpenRouter. No call site has to choose a backend manually.
- **Drop-in API** — same `SimpleMessage` shape, same `temperature` / `maxTokens` / `retries` semantics, same return type as `openrouter.getJsonCompletion`.
- **Defensive normalization** for the Orchestrator's stricter validator and Qwen's default thinking behavior.
- **Per-call `debug` flag** for opt-in request/response logging.

## Architecture

```
            ┌──────────────────────────────────┐
            │ generative-content.ts call site  │
            │   model = input.model            │
            │        ?? DEFAULT_*_MODEL        │
            └──────────────┬───────────────────┘
                           │
                           ▼
                ┌─────────────────────┐
                │ pickClient(model)   │
                │  urn:air:*,         │
                │  civitai/* → civitai│
                │  else      → openR  │
                └────────┬────────────┘
              ┌──────────┴───────────┐
              ▼                      ▼
   ┌────────────────────┐ ┌────────────────────┐
   │ civitaiLLM         │ │ openrouter         │
   │ src/server/        │ │ src/server/        │
   │   services/ai/     │ │   services/ai/     │
   │   civitai-llm.ts   │ │   openrouter.ts    │
   └─────────┬──────────┘ └─────────┬──────────┘
             │                      │
             ▼                      ▼
   Orchestrator                OpenRouter
   /v1/chat/completions        /api/v1/chat/completions
```

Dispatcher rule (`src/server/games/daily-challenge/generative-content.ts`):

```ts
function pickClient(model: string) {
  if (isCivitaiHostedModel(model)) {
    if (!civitaiLLM) throw new Error('Civitai LLM not connected');
    return civitaiLLM;
  }
  if (!openrouter) throw new Error('OpenRouter not connected');
  return openrouter;
}
```

URN- and `civitai/`-prefixed models hit the Civitai LLM client. All other model strings (`openai/*`, `anthropic/*`, `moonshotai/*`, `stepfun/*`, etc.) stay on OpenRouter.

## Files

| File                                                      | Purpose                                                                               |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `src/server/services/ai/civitai-llm.ts`                   | Thin OpenAI-compatible client + defenses                                              |
| `src/server/services/ai/openrouter.ts`                    | OpenRouter SDK wrapper; hosts `AI_MODELS` constants (including Civitai-hosted models) |
| `src/server/games/daily-challenge/generative-content.ts`  | Dispatcher, per-function model defaults, five call sites                              |
| `src/components/Challenge/Playground/ModelSelector.tsx`   | Mod-only model picker                                                                 |
| `src/components/Challenge/Playground/playground.store.ts` | Zustand store; versioned `migrate` keeps persisted defaults current                   |

## Public API

```ts
import { civitaiLLM } from '~/server/services/ai/civitai-llm';

const result = await civitaiLLM!.getJsonCompletion<MyShape>({
  model: 'civitai/qwen3.8',
  messages: [
    { role: 'system', content: 'You are a JSON-producing assistant.' },
    { role: 'user', content: 'Return {"hello":"world"}.' },
  ],
  temperature: 1,
  maxTokens: 8192, // default
  retries: 3,
  debug: false, // opt-in per-call info logging
  suppressThinking: false, // opt-in JSON-only directive for thinking models
});
```

`SimpleMessage` is re-exported from `civitai-llm.ts` so callers don't need to import from both modules.

In practice, the daily-challenge call sites go through a file-local `pickClient(model)` helper in `generative-content.ts` rather than importing `civitaiLLM` directly, so the URN-prefix routing rule stays in one place:

```ts
const result = await pickClient(model).getJsonCompletion<MyShape>({ model, messages });
```

If a second consumer needs the same routing, promote `pickClient` to a shared module (e.g. `src/server/services/ai/dispatch.ts`) and import it from both sites.

## Built-in Defenses

The Orchestrator's chat endpoint and the Qwen3 family have a few sharp edges. The client handles them so call sites stay clean.

### 1. Content-array flattening (`normalizeMessage`)

OpenAI and OpenRouter accept `content` as either a `string` or an array of `{ type: 'text' | 'image_url', ... }` parts. The Orchestrator's validator rejects arrays for text-only messages (`The JSON value could not be converted to System.String`). The client flattens text-only arrays to a joined string before sending. Note the rejection is specific to text-only arrays — arrays containing an `image_url` part are accepted, so those pass through unchanged and vision works (see Known Limits).

### 2. Thinking-mode suppression (opt-in)

Some models (e.g. Qwen3 thinking variants) emit chain-of-thought reasoning by default. With creative prompts they can consume the entire `max_tokens` budget on preamble and return `finish_reason: length` before producing JSON.

Callers can opt in via `suppressThinking: true`, which appends a "JSON only" directive to the last user message:

```
IMPORTANT: Respond with ONLY the raw JSON object. Do NOT include any
analysis, planning, thinking steps, markdown fences, or preamble before
or after the JSON. Begin your response with `{` and end with `}`.
```

Off by default — the client stays model-agnostic. Note that this directive only trims the preamble; it does not stop the model reasoning. The soft `/no_think` token is ignored by the current proxy build, but `chat_template_kwargs: { enable_thinking: false }` and `response_format: { type: 'json_object' }` are both accepted. Only `response_format` is stronger; `chat_template_kwargs` does not suppress reasoning either — see [Routing to a Civitai-hosted Model](#routing-to-a-civitai-hosted-model).

### 3. JSON extraction fallbacks (`extractJsonSlice`)

When parsing fails, the client tries three candidates in order:

1. Raw content (`JSON.parse(content)`).
2. Fenced block: ` ```json … ``` `.
3. **Slice**: substring from the first `{` to the last `}`.

This catches cases where the model wraps JSON in prose despite the instruction.

### 4. Trailing-slash normalization

`env.ORCHESTRATOR_ENDPOINT` may be set with a trailing slash. The constructor strips trailing slashes before composing `${endpoint}/v1/chat/completions`.

### 5. Retries

Same retry semantics as `openrouter.getJsonCompletion`: on "no content" or "all JSON candidates failed", recurse with `retries - 1` until exhausted. An HTTP 5xx is retried the same way; other HTTP errors throw at once. `debug` is forwarded through recursive calls.

## Daily-Challenge Defaults

Every daily-challenge stage (reviews, winner picks, articles, collection details, theme elements, resource concepts) runs on `civitai/qwen3.8` through the orchestrator, with GPT-6 Luna on OpenRouter as the fallback. Any call site can pass another model through the dispatcher, e.g. from the Playground.

`src/server/games/daily-challenge/generative-content.ts`:

```ts
const DEFAULT_MODEL: AIModel = 'civitai/qwen3.8';
const FALLBACK_MODEL: AIModel = AI_MODELS.GPT_6_LUNA;
export const DEFAULT_REVIEW_MODEL: AIModel = DEFAULT_MODEL;
export const REVIEW_FALLBACK_MODEL: AIModel = FALLBACK_MODEL;
```

The comment above the constants has the rationale. Every function called without a model goes through `withFallback`: when `DEFAULT_MODEL` fails, it retries on `FALLBACK_MODEL` and logs `daily-challenge-<stage>-fallback` to Axiom (`collection`, `article`, `theme-elements`, `resource-concept`, `winners`). An explicit `model` (the Playground) gets no fallback.

The review job wraps the default in `reviewWithFallback` (`review-fallback.ts`): when the default model fails, the entry is reviewed again on `REVIEW_FALLBACK_MODEL` and a `daily-challenge-review-fallback` event (with the error) goes to Axiom.

To compare a candidate model against production, set the challenge config's `reviewShadow` to `{ model, sampleRate }` (default `null`, off). `reviewWithShadow` (`review-shadow.ts`) re-runs that share of reviews on the candidate and logs both outcomes to Axiom as `daily-challenge-review-shadow`. Only the production review is returned and the shadow is never awaited.

Caller-supplied `input.model` overrides the default at every site. The mod-only Playground (`ModelSelector.tsx`) is the primary way to override interactively.

## Routing to a Civitai-hosted Model

To make a call site use a Civitai-hosted model:

1. Confirm the model is registered in `AI_MODELS` (`src/server/services/ai/openrouter.ts`). URN-shaped and `civitai/*` values route to this client automatically.
2. Pass the URN or `civitai/*` alias as `input.model` (or set it as the call-site default).
3. If the model emits chain-of-thought by default, pass `suppressThinking: true`.
4. Optionally surface the model in `ModelSelector.tsx` for mod testing.

No dispatcher change is needed — prefix routing already directs all `urn:air:*` and `civitai/*` models to the Civitai LLM client.

The Orchestrator accepts both `chat_template_kwargs` and `response_format`, so either can be set directly on the request body instead of the prompt-based workaround:

```ts
const body = {
  model,
  messages: finalMessages,
  temperature,
  max_tokens: maxTokens,
  stream: false,
  response_format: { type: 'json_object' },
  chat_template_kwargs: { enable_thinking: false },
};
```

Measured 2026-09-21 against the abliterated Qwen3.6-35B model (since retired from the orchestrator): both return 200. `response_format` returns bare JSON (31 completion tokens, `finish_reason: stop`, no preamble and no fence), though accuracy was not evaluated, and in the probe run its answer to an arithmetic word problem was wrong while the un-flagged arms had derived the correct value. `chat_template_kwargs: { enable_thinking: false }` is accepted but does NOT suppress reasoning on this model: probed at `max_tokens: 400` with and without it on an identical prompt, both arms returned 400 completion tokens with `finish_reason: length`, both still mid-derivation, with ~1,000 characters of prose before the JSON in each, and neither emitted a fence. Do not reach for it to control cost or latency without measuring the model you are actually calling. Neither is wired into the client yet.

## Env Vars

| Var                                                     | Used For                                           |
| ------------------------------------------------------- | -------------------------------------------------- |
| `ORCHESTRATOR_ENDPOINT`                                 | Base URL. Trailing slashes are stripped.           |
| `SERVICE_CLIENT_ID` + `SERVICE_CLIENT_SECRET` + `ORCHESTRATOR_RESOURCE` | Auth-hub service client whose token is the bearer. |
| `ORCHESTRATOR_ACCESS_TOKEN`                             | Bearer token when no service client is set.        |

If the endpoint is unset, or neither a service client nor `ORCHESTRATOR_ACCESS_TOKEN` is set, `civitaiLLM` exports as `undefined`. The dispatcher then throws `'Civitai LLM not connected'` if a `urn:air:*` or `civitai/*` model is requested, surfacing a clear setup error instead of an opaque network failure.

## Debugging

```ts
await civitaiLLM!.getJsonCompletion({ model, messages, debug: true });
```

When `debug: true`, the client emits two log lines per attempt:

```
[civitai-llm] REQUEST { model, maxTokens, retries, messageCount }
[civitai-llm] RESPONSE { finishReason, contentLength }
```

Errors are always logged (HTTP non-2xx and final JSON parse failure), regardless of `debug`.

For richer per-message dumps (full prompt content, image URLs, content tails), check the file's git history — earlier revisions had extensive logging that can be cherry-picked back when investigating a regression.

## Known Limits

- **Streaming**: not implemented. The endpoint supports SSE (`stream: true`); add a `streamChatCompletion` method when a consumer needs it.
- **Tool calls**: not implemented. Add `runAgentLoop` parity with `openrouter.ts` if/when the Orchestrator supports OpenAI-format tool calls through Qwen.
- **Vision**: works. Image-bearing content arrays are forwarded unchanged and the model tokenises them — a 512px image took `prompt_tokens` from 34 to 292 on the abliterated Qwen3.6-35B model (since retired), which described detail present only in the pixels, at every nsfwLevel.
- **Token usage**: `getJsonCompletionWithUsage` returns the answering attempt's `usage` (tries that failed before it are not counted), and `getCompletionWithUsage` in the daily-challenge pipeline passes it on. No Civitai-hosted model has a rate in `MODEL_BUZZ_RATES`, so their estimated Buzz cost is still 0.

## See Also

- [Challenge Platform](./challenge-platform.md) — primary consumer of these clients.
- `src/server/services/ai/openrouter.ts` — `AI_MODELS` lives here; reuse it from both clients.
