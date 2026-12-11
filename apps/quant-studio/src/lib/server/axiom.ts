// Pod stdout is not shipped to Axiom, so anything support needs to look up goes through here.
import { createAxiomLogger, safeError } from '@civitai/axiom';

const logger = createAxiomLogger();

// `app` separates these events from the main app's in the shared datastream. The datastream is a
// literal so the root axiom-datastream-ledger test can check it is provisioned.
export function logToAxiom(data: Record<string, unknown>) {
  return logger.logToAxiom({ app: 'quant-studio', ...data }, 'civitai-prod');
}

export { safeError };
