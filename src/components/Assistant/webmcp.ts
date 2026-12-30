import { useEffect, useSyncExternalStore } from 'react';
import type { ChatTool, ChatToolCall } from '@civitai/components-chat/civitai-chat';
import type { CivBotToolName } from '@civitai/shared/civbot';

/** A tool the page offers to an agent: WebMCP's `ToolManagerTool` (https://webmachinelearning.github.io/webmcp/). */
export interface SiteTool {
  /** One of `CIVBOT_TOOLS`, which says the capability a moderator can switch it off with. */
  name: CivBotToolName;
  naturalLanguageProperties: {
    title?: string;
    description: string;
    inputSchema: Record<string, unknown>;
    outputSchema: Record<string, unknown>;
    annotations?: {
      readOnlyHint?: boolean;
      untrustedContentHint?: boolean;
      consequentialHint?: boolean;
    };
  };
  /** Its result has to serialize to JSON. */
  execute(input: Record<string, unknown>, options: { signal: AbortSignal }): unknown;
  /**
   * Asked by CivBot before each call, with the number of the reply it is in (a new number for each
   * message the user sends): a refusal stops the call. A browser's own agent is not asked.
   */
  beforeCall?(input: Record<string, unknown>, context: { reply: number }): SiteToolDecision;
  /** How CivBot shows a call of it, in place of a plain row: a DOM node or a string. */
  render?(call: ChatToolCall): unknown;
}

export type SiteToolDecision = { allow: true } | { refuse: string };

interface ToolManager {
  registerTool(tool: SiteTool, options?: { signal?: AbortSignal }): Promise<void>;
}

const registered = new Map<string, SiteTool>();
const listeners = new Set<() => void>();
const none: Record<string, ChatTool> = {};
let snapshot = none;

function changed() {
  snapshot = Object.fromEntries(
    [...registered].map(([name, { naturalLanguageProperties, execute, render }]) => [
      name,
      {
        description: naturalLanguageProperties.description,
        inputSchema: naturalLanguageProperties.inputSchema,
        execute,
        ...(render ? { render } : {}),
      },
    ])
  );
  listeners.forEach((listener) => listener());
}

/** Offers `tool` to CivBot, and to the browser's own agent where it has WebMCP, until the returned function is called. */
export function registerSiteTool(tool: SiteTool): () => void {
  registered.set(tool.name, tool);
  changed();

  const removed = new AbortController();
  const manager = (window as Window & { toolManager?: ToolManager }).toolManager;
  // A browser that refuses the tool (a name it still holds, a schema it rejects) leaves it to CivBot.
  manager?.registerTool(tool, { signal: removed.signal }).catch(() => undefined);

  return () => {
    removed.abort();
    if (registered.get(tool.name) !== tool) return;
    registered.delete(tool.name);
    changed();
  };
}

/** What the page's own tool says about this call; a tool without `beforeCall` allows it. */
export function siteToolDecision(
  name: string,
  input: unknown,
  context: { reply: number }
): SiteToolDecision {
  const tool = registered.get(name);
  return tool?.beforeCall
    ? tool.beforeCall((input ?? {}) as Record<string, unknown>, context)
    : { allow: true };
}

/** Offers `tool` while the component is mounted. Keep `tool` the same object between renders. */
export function useSiteTool(tool: SiteTool) {
  useEffect(() => registerSiteTool(tool), [tool]);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** What the page offers right now, as tools for `<civitai-chat>`. */
export function useSiteTools(): Record<string, ChatTool> {
  return useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => none
  );
}
