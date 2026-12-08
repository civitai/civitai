type FrameStep = { $type?: string; output?: unknown };
type RepeatLike = {
  $type?: string;
  name?: string;
  input?: { template?: { $type?: string }; for?: { $ref?: string } };
  output?: { steps?: FrameStep[]; frames?: unknown };
};

const finishedWithNoFrames = (step: RepeatLike) =>
  step.$type === 'videoFrameExtraction' &&
  Array.isArray(step.output?.frames) &&
  step.output.frames.length === 0;

/** Whether a workflow step is a repeat over frames of this step type, by what was submitted or what came back. */
export function isFrameRepeatOf(step: unknown, frameType: string) {
  const repeat = step as RepeatLike;
  return (
    repeat.$type === 'repeat' &&
    (repeat.input?.template?.$type === frameType || repeat.output?.steps?.[0]?.$type === frameType)
  );
}

/**
 * Whether the workflow ran frame extraction and every extraction finished with no frames: the
 * video is shorter than the frame interval, and a resubmit extracts nothing again.
 */
export function extractedNoFrames(steps: unknown[]) {
  const extractions = (steps as RepeatLike[]).filter(
    (step) => step.$type === 'videoFrameExtraction'
  );
  return extractions.length > 0 && extractions.every(finishedWithNoFrames);
}

/**
 * Every frame step of this type across all of a workflow's frame repeats. A repeat that came back
 * without frames, or a frame extraction with no repeat of this type to match it, counts as one
 * frame with no output, unless its extraction finished with no frames: that pass contributes none.
 */
export function framesOfType(steps: unknown[], frameType: string): FrameStep[] {
  const all = steps as RepeatLike[];
  const emptyExtractions = new Set(
    all.filter((step) => step.name && finishedWithNoFrames(step)).map((step) => step.name)
  );
  const repeats = all.filter(
    (step) =>
      isFrameRepeatOf(step, frameType) &&
      !(emptyExtractions.has(step.input?.for?.$ref) && !step.output?.steps?.length)
  );
  const extractions = all.filter(
    (step) => step.$type === 'videoFrameExtraction' && !emptyExtractions.has(step.name)
  ).length;
  const unmatched = Math.max(0, extractions - repeats.length);
  return [
    ...repeats.flatMap((step) =>
      step.output?.steps?.length ? step.output.steps : [{ $type: frameType }]
    ),
    ...Array.from({ length: unmatched }, () => ({ $type: frameType })),
  ];
}
