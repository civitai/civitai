import { describe, expect, it } from 'vitest';
import { projectedContextPart, readBooleanFlagInputs } from '../projection';

const constraint = (type: string, property: string) => ({
  type,
  property,
  operator: 'eq',
  value: 'x',
});
const segmentRollout = (...constraints: unknown[]) => ({
  type: 'SEGMENT_ROLLOUT_TYPE',
  rank: 1,
  segment: {
    value: true,
    segmentOperator: 'OR_SEGMENT_OPERATOR',
    segments: [{ key: 's', matchType: 'ANY_SEGMENT_MATCH_TYPE', constraints }],
  },
});
const flag = (key: string, rollouts: unknown[], extra: Record<string, unknown> = {}) => ({
  key,
  enabled: true,
  type: 'BOOLEAN_FLAG_TYPE',
  rules: [],
  rollouts,
  ...extra,
});
const STRING = 'STRING_CONSTRAINT_COMPARISON_TYPE';

describe('readBooleanFlagInputs', () => {
  it('reads each boolean flag: entity for a threshold or an entity-id constraint, else the named properties', () => {
    const inputs = readBooleanFlagInputs({
      flags: [
        flag('none', []),
        flag('nulls', null as unknown as unknown[]),
        flag('props', [
          segmentRollout(constraint(STRING, 'userId'), constraint(STRING, 'isModerator')),
          segmentRollout(
            constraint('NUMBER_CONSTRAINT_COMPARISON_TYPE', 'isModerator'),
            constraint('BOOLEAN_CONSTRAINT_COMPARISON_TYPE', 'b'),
            constraint('DATETIME_CONSTRAINT_COMPARISON_TYPE', 'd')
          ),
        ]),
        flag('threshold', [
          { type: 'THRESHOLD_ROLLOUT_TYPE', rank: 1, threshold: { percentage: 5, value: true } },
        ]),
        flag('entity', [segmentRollout(constraint('ENTITY_ID_CONSTRAINT_COMPARISON_TYPE', ''))]),
      ],
    });
    expect(Object.fromEntries(inputs ?? [])).toEqual({
      none: { entity: false, properties: [] },
      nulls: { entity: false, properties: [] },
      props: { entity: false, properties: ['b', 'd', 'isModerator', 'userId'] },
      threshold: { entity: true, properties: [] },
      entity: { entity: true, properties: [] },
    });
  });

  it('leaves out a flag it does not fully recognise, keeping the others', () => {
    const inputs = readBooleanFlagInputs({
      flags: [
        flag('ok', []),
        flag('variant', [], { type: 'VARIANT_FLAG_TYPE' }),
        flag('no-enabled', [], { enabled: undefined }),
        flag('unknown-rollout', [{ type: 'SOMETHING_NEW_ROLLOUT_TYPE' }]),
        flag('unknown-constraint', [segmentRollout(constraint('SOMETHING_NEW_TYPE', 'p'))]),
        flag('constraint-without-property', [segmentRollout({ type: STRING, operator: 'eq' })]),
        flag('threshold-without-body', [{ type: 'THRESHOLD_ROLLOUT_TYPE' }]),
        // A rollout carrying the other kind's object: the engine reads the threshold whatever the
        // type says, so neither reading can be trusted.
        flag('segment-typed-with-threshold', [
          {
            type: 'SEGMENT_ROLLOUT_TYPE',
            segment: { segments: [] },
            threshold: { percentage: 50, value: true },
          },
        ]),
        flag('threshold-typed-with-segment', [
          {
            type: 'THRESHOLD_ROLLOUT_TYPE',
            threshold: { percentage: 50, value: true },
            segment: { segments: [] },
          },
        ]),
        flag('segments-not-a-list', [
          { type: 'SEGMENT_ROLLOUT_TYPE', segment: { segments: 'nope' } },
        ]),
        flag('twice', []),
        flag('twice', []),
        'not an object',
      ],
    });
    expect([...(inputs?.keys() ?? [])]).toEqual(['ok']);
  });

  it('is null for a body with no flags list', () => {
    expect(readBooleanFlagInputs(null)).toBeNull();
    expect(readBooleanFlagInputs({ flags: 'nope' })).toBeNull();
    expect(readBooleanFlagInputs([])).toBeNull();
  });
});

describe('projectedContextPart', () => {
  it('writes each listed property in order, encoded, and marks a missing one', () => {
    expect(projectedContextPart(['a', 'b', 'c'], { c: 'x&y=z', a: '!', d: 'ignored' })).toBe(
      '&=!&!&=x%26y%3Dz'
    );
    expect(projectedContextPart([], { a: '1' })).toBe('');
  });

  it('cannot alias two different value lists', () => {
    const props = ['a', 'b'];
    const parts = [
      projectedContextPart(props, { a: '1&=2', b: '3' }),
      projectedContextPart(props, { a: '1', b: '2&=3' }),
      projectedContextPart(props, { a: '1' }),
      projectedContextPart(props, { a: '1', b: '' }),
      projectedContextPart(props, { a: '1', b: '!' }),
    ];
    expect(new Set(parts).size).toBe(parts.length);
  });
});
