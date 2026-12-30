import type { ChatTool } from '@civitai/components-chat/civitai-chat';
import {
  createKnowledgeRegistry,
  knowledgeTools as sharedKnowledgeTools,
  loadVoice as sharedLoadVoice,
  relatedQuestions as sharedRelatedQuestions,
  type Voice,
} from '@civitai/shared/civbot-knowledge';

export { knowledgeInstructions, speakingAs, type Voice } from '@civitai/shared/civbot-knowledge';

// Same origin: the registry sends browsers no CORS headers (`/api/assistant/registry/subscribe`).
const registry = createKnowledgeRegistry('/api/assistant/registry');

export const knowledgeTools = (site: string): Record<string, ChatTool> =>
  sharedKnowledgeTools(registry, site);

export const relatedQuestions = (about: string, site: string, signal?: AbortSignal) =>
  sharedRelatedQuestions(registry, about, site, signal);

export const loadVoice = (persona: string, site: string): Promise<Voice> =>
  sharedLoadVoice(registry, persona, site);
