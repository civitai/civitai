/**
 * `generationDataRequiresLogin` for code outside React (the generator store). Its own module, with no
 * imports, so FeatureFlagsProvider can set it from the viewer's flags without pulling the store's
 * graph into everything that renders the provider. Off until the provider sets it.
 */
let enabled = false;

export function setGenerationDataRequiresLogin(value: boolean) {
  enabled = value;
}

export const isGenerationDataRequiresLogin = () => enabled;
