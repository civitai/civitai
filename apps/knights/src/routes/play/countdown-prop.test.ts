import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { compile } from 'svelte/compiler';
import { describe, expect, it } from 'vitest';

// Countdown restarts its clock whenever its `seconds` prop's dependencies change. Every stats signal rebuilds the play
// page's `screen` object, so a `seconds` that reads `screen` restarted the rest countdown at the page-load value on each
// settled verdict. The page has no DOM harness, so this reads what the compiler wires the prop to.
const source = readFileSync(fileURLToPath(new URL('./PlayerPlay.svelte', import.meta.url)), 'utf8');
const client = compile(source, { generate: 'client', filename: 'PlayerPlay.svelte' }).js.code;

function countdownSecondsGetter(code: string): string {
  const calls = [...code.matchAll(/Countdown\(/g)];
  expect(calls).toHaveLength(1);
  const after = code.slice(calls[0].index);
  const getter = after.match(/get seconds\(\) \{([\s\S]*?)\n\s*\}/);
  if (!getter) throw new Error('no seconds getter on the Countdown call');
  // An expression prop is memoised into its own derived (`$.get($0)`): read what that derived computes.
  const memo = getter[1].match(/\$\.get\((\$\d+)\)/);
  if (!memo) return getter[1];
  // Memo names restart in each block, so the one meant is the nearest defined before the call.
  const before = code.slice(0, calls[0].index);
  const defs = [
    ...before.matchAll(
      new RegExp(`(?:let|const) \\${memo[1]} = \\$\\.derived\\(([^\\n]*)\\);`, 'g')
    ),
  ];
  if (!defs.length) throw new Error(`no derived ${memo[1]} for the seconds getter`);
  return defs[defs.length - 1][1];
}

describe('play page rest countdown', () => {
  it('takes its seconds from a primitive, not from the `screen` object a stats signal rebuilds', () => {
    const body = countdownSecondsGetter(client);
    expect(body).toMatch(/\$\.get\(pausedSeconds\)/);
    expect(body).not.toMatch(/\$\.get\(screen\)/);
  });
});
