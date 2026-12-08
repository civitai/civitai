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
 * Whether the workflow ran frame extraction and every extraction finished with no frames: the
 * video is shorter than the frame interval, and a resubmit extracts nothing again.
 */
export function extractedNoFrames(steps: unknown[]) {
  const extractions = (steps as { $type?: string; output?: { frames?: unknown } }[]).filter(
    (step) => step.$type === 'videoFrameExtraction'
  );
  return (
    extractions.length > 0 &&
    extractions.every(
      (step) => Array.isArray(step.output?.frames) && step.output.frames.length === 0
    )
  );
}

/**
 * Every frame step of this type across all of a workflow's frame repeats. A repeat that came back
 * without frames, or a frame extraction with no repeat of this type to match it, counts as one
 * frame with no output.
 */
export function framesOfType(steps: unknown[], frameType: string): FrameStep[] {
  const repeats = (steps as RepeatLike[]).filter((step) => isFrameRepeatOf(step, frameType));
  const extractions = (steps as RepeatLike[]).filter(
    (step) => step.$type === 'videoFrameExtraction'
  ).length;
  const unmatched = Math.max(0, extractions - repeats.length);
  return [
    ...repeats.flatMap((step) =>
      step.output?.steps?.length ? step.output.steps : [{ $type: frameType }]
    ),
    ...Array.from({ length: unmatched }, () => ({ $type: frameType })),
  ];
}
