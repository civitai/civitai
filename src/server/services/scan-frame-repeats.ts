type FrameStep = { $type?: string; output?: unknown };
type RepeatLike = {
  $type?: string;
  input?: { template?: { $type?: string } };
  output?: { steps?: FrameStep[] };
};

/** Whether a workflow step is a repeat over frames of this step type, by what was submitted or what came back. */
export function isFrameRepeatOf(step: unknown, frameType: string) {
  const repeat = step as RepeatLike;
  return (
    repeat.$type === 'repeat' &&
    (repeat.input?.template?.$type === frameType || repeat.output?.steps?.[0]?.$type === frameType)
  );
}

/**
 * Every frame step of this type across all of a workflow's frame repeats. A repeat that came back
 * without frames counts as one frame with no output.
 */
export function framesOfType(steps: unknown[], frameType: string): FrameStep[] {
  return (steps as RepeatLike[])
    .filter((step) => isFrameRepeatOf(step, frameType))
    .flatMap((step) => (step.output?.steps?.length ? step.output.steps : [{ $type: frameType }]));
}
