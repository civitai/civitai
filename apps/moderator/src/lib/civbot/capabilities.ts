import {
  CIVBOT_CAPABILITIES_WITH_TOOLS,
  CIVBOT_TOOLS,
  type CivBotCapability,
} from '@civitai/shared/civbot';

const JOB_STEPS: Partial<Record<CivBotCapability, string>> = {
  generation: 'Orchestrator run_step / run_workflow with a generation step',
  training: 'Orchestrator run_step / run_workflow with a training step',
};

/** What turning a capability off stops, for the switch's description. */
export function capabilityGates(capability: CivBotCapability): string[] {
  const tools = Object.entries(CIVBOT_TOOLS)
    .filter(([, gate]) => gate === capability)
    .map(([name]) => name);
  const job = JOB_STEPS[capability];
  return [...tools, ...(job ? [job] : [])];
}

/** No page tool needs it yet, so users are never shown it. */
export const hasNoTools = (capability: CivBotCapability) =>
  !CIVBOT_CAPABILITIES_WITH_TOOLS.includes(capability);
