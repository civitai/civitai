// The marketplace category set lives in `@civitai/shared` so App Assistant's listing-text tool,
// which the assistant runner bundles without civitai's `src/`, checks the same set. One source.
export * from '@civitai/shared/marketplace-categories';
