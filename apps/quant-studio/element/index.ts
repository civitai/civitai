// Entry for the <civitai-quant-studio> bundle (`pnpm build:element`). Importing the component
// registers the element; the CSS is emitted alongside for the host page to <link>.
import './element.css';

// A host can load this module more than once, and a second define of the tag throws.
if (!customElements.get('civitai-quant-studio')) {
  await import('./CivitaiQuantStudio.svelte');
}

export type { QuantStudioElementHost } from './host';
export type { QuantLocation } from '$lib/host';
