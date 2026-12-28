// What flow code needs from whichever page hosts it (the standalone shell or the web component on
// civitai.com). Flow code imports from here, never from $app/* or $env/*.
import { getContext, setContext } from 'svelte';
import type { QuantBackend } from './backend';

export type QuantLocation =
  | { view: 'home' }
  | { view: 'new'; modelVersionId?: number; format?: string };

export interface HostContext {
  backend: QuantBackend;
  /** The main app's origin, for model page links. */
  civitaiUrl: string;
  /** Whether Share shows: the `quantStudioShare` flag for this user. */
  shareEnabled: boolean;
  hrefFor(location: QuantLocation): string;
  navigate(location: QuantLocation): void;
}

const KEY = Symbol('quant-studio-host');

export const setHostContext = (context: HostContext) => setContext(KEY, context);

export function getHost(): HostContext {
  const context = getContext<HostContext | undefined>(KEY);
  if (!context) throw new Error('Quant Studio rendered without a host context.');
  return context;
}

export function locationHref(location: QuantLocation): string {
  if (location.view === 'home') return '/';
  const query = new URLSearchParams();
  if (location.modelVersionId) query.set('modelVersionId', String(location.modelVersionId));
  if (location.format) query.set('format', location.format);
  const search = query.toString();
  return `/new${search ? `?${search}` : ''}`;
}

export const modelPageUrl = (civitaiUrl: string, modelId: number, modelVersionId: number) =>
  `${civitaiUrl}/models/${modelId}?modelVersionId=${modelVersionId}`;
