import type {
  ChatCompletionInput,
  ChatCompletionStepTemplate,
} from '@civitai/orchestration-client';

/**
 * Default vision-capable model. `gpt-4o-mini` accepts text + image inputs
 * and is the cheapest option for prompt-from-image style tasks. The
 * orchestrator only prices provider-prefixed ids: the bare `gpt-4o-mini` is
 * rejected at submit with "no price is known for it".
 */
export const DEFAULT_CHAT_COMPLETION_MODEL = 'openai/gpt-4o-mini';

/**
 * Input shape for {@link createChatCompletionStep}. Same as the SDK's
 * `ChatCompletionInput` but with `model` optional (defaults to
 * {@link DEFAULT_CHAT_COMPLETION_MODEL} when omitted).
 *
 * For image input, include a content part with
 * `imageUrl: { url, detail }` (or snake-case `image_url`) inside a user
 * message — the orchestrator accepts both spellings.
 */
export type ChatCompletionStepInput = Omit<ChatCompletionInput, 'model'> & {
  model?: string;
};

/**
 * Build a `chatCompletion` step suitable for inclusion in a workflow.
 * Use this in any handler that wants to chain a chat completion before a
 * generation step — the step's `output.choices[0].message.content` can
 * then be referenced by the downstream step via
 * `{ $ref: '$N', path: 'output.choices[0].message.content' }`.
 *
 * Pass `suppressOutput: true` to keep the chat output off user-visible
 * results (typical when the chat output feeds another step).
 */
export function createChatCompletionStep(
  input: ChatCompletionStepInput,
  options?: { name?: string; suppressOutput?: boolean }
): ChatCompletionStepTemplate {
  return {
    $type: 'chatCompletion',
    name: options?.name,
    input: {
      ...input,
      model: input.model ?? DEFAULT_CHAT_COMPLETION_MODEL,
    },
    metadata: options?.suppressOutput ? { suppressOutput: true } : undefined,
  };
}
