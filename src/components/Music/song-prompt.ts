/** Songs made before custom modes took `prompt` store their description as `musicDescription`; show it as a style. */
export function songPromptOf(meta: Record<string, unknown> | null | undefined) {
  if (typeof meta?.musicDescription === 'string')
    return { label: 'Style', text: meta.musicDescription } as const;
  if (typeof meta?.prompt === 'string') return { label: 'Prompt', text: meta.prompt } as const;
  return { label: 'Style', text: undefined } as const;
}
