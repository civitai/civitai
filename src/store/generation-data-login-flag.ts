// No imports: keeps FeatureFlagsProvider from pulling the generator store's graph into every page.
let enabled = false;

export function setGenerationDataRequiresLogin(value: boolean) {
  enabled = value;
}

export const isGenerationDataRequiresLogin = () => enabled;
