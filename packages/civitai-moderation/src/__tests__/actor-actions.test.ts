import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import * as schema from '../schema';
import { ACTOR_ACTIONS, MOD_ACTION } from '../schema';

// An action whose input has a `userId` names someone the spoke acts for, so it must be an ACTOR_ACTION or
// the spoke takes the moderator from an unsigned body. Listed here: those whose `userId` is not a moderator.
const USER_ID_IS_NOT_A_MODERATOR: ReadonlySet<string> = new Set([
  MOD_ACTION.imageTagModerate, // the player whose vote completed the consensus
]);

function inputSchema(key: string): z.ZodObject {
  const found = (schema as Record<string, unknown>)[`${key}Input`];
  if (!(found instanceof z.ZodObject))
    throw new Error(`MOD_ACTION.${key} has no ${key}Input object schema to classify`);
  return found;
}

describe('ACTOR_ACTIONS', () => {
  it('is exactly the actions whose input names an acting moderator', () => {
    const naming = Object.entries(MOD_ACTION)
      .filter(
        ([key, action]) =>
          'userId' in inputSchema(key).shape && !USER_ID_IS_NOT_A_MODERATOR.has(action)
      )
      .map(([, action]) => action);
    expect(naming.length).toBeGreaterThan(0);
    expect([...ACTOR_ACTIONS].sort()).toEqual(naming.sort());
  });
});
