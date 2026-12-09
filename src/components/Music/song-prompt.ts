/**
 * What a song was made from: a style (with written lyrics), or a single prompt for the simple
 * modes, Seed Audio and Sonilo, which store no style.
 */
export function songPromptOf(meta: Record<string, unknown> | null | undefined) {
  if (typeof meta?.musicDescription === 'string')
    return { label: 'Style', text: meta.musicDescription } as const;
  if (typeof meta?.prompt === 'string') return { label: 'Prompt', text: meta.prompt } as const;
  return { label: 'Style', text: undefined } as const;
}
