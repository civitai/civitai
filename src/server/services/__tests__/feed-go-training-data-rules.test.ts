import { readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { REDIS_KEYS } from '~/server/redis/client';

/**
 * feed-go serves a public model body listing a Training Data file only while the live fields of
 * this hash are exactly its own rule set id (apps/feed-go/DESIGN.md §16.8). What the one writer (the
 * `training-data-rules-live-writer` job) writes there is pinned in
 * src/server/jobs/__tests__/training-data-rules-live-writer.test.ts; this pins the key both sides name.
 */

const GO_RULES = path.resolve(
  __dirname,
  '../../../../apps/feed-go/internal/v1models/trainingdata_rules.go'
);

describe('feed-go training data rules key', () => {
  it('writes the key feed-go reads', () => {
    // A cross-app pin: feed-go's KeyTrainingDataRulesLive must name this hash.
    expect(REDIS_KEYS.FEED_GO.TRAINING_DATA_RULES_LIVE).toBe('feed-go:training-data-rules-live');
    const go = /^const KeyTrainingDataRulesLive = "([^"]+)"$/m.exec(readFileSync(GO_RULES, 'utf8'));
    expect(go?.[1]).toBe('feed-go:training-data-rules-live');
  });
});
