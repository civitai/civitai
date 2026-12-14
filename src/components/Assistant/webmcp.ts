import { useEffect, useSyncExternalStore } from 'react';
import type { ChatTool } from '@civitai/components-chat/civitai-chat';

/** A tool the page offers to an agent, in WebMCP's shape (`navigator.modelContext.registerTool`). */
export interface SiteTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  execute(input: Record<string, unknown>): unknown;
}

interface ModelContext {
  registerTool(tool: SiteTool): void;
  unregisterTool(name: string): void;
}

const registered = new Map<string, SiteTool>();
const listeners = new Set<() => void>();
let snapshot: Record<string, SiteTool> = {};

function changed() {
  snapshot = Object.fromEntries(registered);
  listeners.forEach((listener) => listener());
}

// Where the browser has no WebMCP, the page's own registry stands in for it, so code written against
// `navigator.modelContext` works either way and CivBot sees what it registers.
const shim: ModelContext = {
  registerTool(tool) {
    registered.set(tool.name, tool);
    changed();
  },
  unregisterTool(name) {
    if (registered.delete(name)) changed();
  },
};

function modelContext(): ModelContext {
  const host = navigator as Navigator & { modelContext?: ModelContext };
  if (!host.modelContext)
    Object.defineProperty(host, 'modelContext', { value: shim, configurable: true });
  return host.modelContext!;
}

/** Offers `tool` until the returned function is called. A browser's own agent sees it too, where it has WebMCP. */
export function registerSiteTool(tool: SiteTool): () => void {
  const context = modelContext();
  shim.registerTool(tool);
  if (context !== shim) context.registerTool(tool);
  return () => {
    if (registered.get(tool.name) !== tool) return;
    shim.unregisterTool(tool.name);
    if (context !== shim) context.unregisterTool(tool.name);
  };
}

/** Offers `tool` while the component is mounted. Keep `tool` the same object between renders. */
export function useSiteTool(tool: SiteTool) {
  useEffect(() => registerSiteTool(tool), [tool]);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const none: Record<string, SiteTool> = {};

/** What the page offers right now, as tools for `<civitai-chat>`. */
export function useSiteTools(): Record<string, ChatTool> {
  const tools = useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => none
  );
  return tools as Record<string, ChatTool>;
}
