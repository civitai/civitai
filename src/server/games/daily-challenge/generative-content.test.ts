import { describe, it, expect } from 'vitest';
import {
  buildCategoryReviewSchema,
  buildFallbackMessages,
  injectRubrics,
  RESPONSE_SCHEMA,
} from './generative-content';
import { challengeJudgingCategoriesSchema } from '~/server/schema/challenge.schema';
import type { JudgingConfig } from './daily-challenge.utils';
import { stripLeadingWhitespace } from '~/utils/string-helpers';

// Prompts are written without leading whitespace so stripLeadingWhitespace() is a no-op and the
// expected strings below are the exact bytes prepareSystemMessage() emits.
function makeConfig(review: string): JudgingConfig {
  return {
    judgeId: 1,
    userId: 2,
    sourceCollectionId: null,
    reviewTemplate: null,
    prompts: {
      systemMessage: 'You are the judge.',
      collection: 'collection prompt',
      article: 'article prompt',
      content: 'content prompt',
      review,
      winner: 'winner prompt',
    },
  };
}

type ReviewCategory = { key: string; name: string; criteria: string };

function makeInput(config: JudgingConfig, categories?: ReviewCategory[]) {
  return {
    theme: 'Space',
    creator: 'alice',
    imageUrl: 'https://example.com/img.png',
    config,
    categories,
    nsfw: false,
  };
}

function systemText(messages: ReturnType<typeof buildFallbackMessages>): string {
  const content = messages[0].content;
  if (typeof content === 'string') return content;
  const textItem = content.find((c) => c.type === 'text') as { type: 'text'; text: string };
  return textItem.text;
}

const CATS: ReviewCategory[] = [
  { key: 'theme', name: 'Theme', criteria: 'fits the theme' },
  { key: 'aesthetic', name: 'Aesthetic', criteria: 'looks good' },
];

// buildFallbackMessages/injectRubrics splice the rubric block STRING the caller (generateReview)
// already resolved — they never fetch rubric text themselves — so these fixtures stand in for
// whatever resolveRubricBlock returns. Real rubric text lives only in the DB, never in the repo.
const RUBRIC: Record<string, string> = {
  theme: 'THEME SCORING (0-10):\nfixture theme rubric.',
  wittiness: 'WITTINESS SCORING (0-10):\nfixture wittiness rubric.',
  humor: 'HUMOR SCORING (0-10):\nfixture humor rubric.',
  aesthetic: 'AESTHETIC SCORING (0-10):\nfixture aesthetic rubric.',
};
const CATS_BLOCK = [RUBRIC.theme, RUBRIC.aesthetic].join('\n\n');
const DEFAULT_BLOCK = [RUBRIC.theme, RUBRIC.wittiness, RUBRIC.humor, RUBRIC.aesthetic].join('\n\n');

describe('injectRubrics', () => {
  it('returns the prompt unchanged (referentially) when the sentinel is absent', () => {
    const prompt = 'Score the entry fairly and strictly.';
    expect(injectRubrics(prompt, CATS_BLOCK)).toBe(prompt);
  });

  it('replaces the sentinel with the joined rubric blocks when present', () => {
    const prompt = 'A {{SCORING_RUBRICS}} B';
    const out = injectRubrics(prompt, CATS_BLOCK);
    expect(out).toBe(`A ${CATS_BLOCK} B`);
    expect(out).not.toContain('{{SCORING_RUBRICS}}');
  });
});

describe('buildFallbackMessages — backward-compatibility invariant', () => {
  it('sentinel absent + categories present → injection is a no-op (review prompt appears raw)', () => {
    const review = 'Score the entry fairly and strictly.';
    const config = makeConfig(review);
    const messages = buildFallbackMessages(makeInput(config, CATS), CATS_BLOCK);
    const text = systemText(messages);

    // The review prompt appears verbatim (no rubric spliced in) — the invariant that matters when
    // the sentinel is absent. The category schema is used as-is (aestheticFlaws is an intentional
    // Task-3 addition, not part of the injection path).
    const expected = `${config.prompts.systemMessage}\n\n${stripLeadingWhitespace(
      review
    )}\n\nReply with json\n\n${stripLeadingWhitespace(buildCategoryReviewSchema(CATS))}`;
    expect(text).toBe(expected);
    expect(text).not.toContain('THEME SCORING');
    expect(text).not.toContain('AESTHETIC SCORING');
  });

  it('no categories (fixed daily path) → review prompt untouched, fixed schema, no rubric text', () => {
    const review = 'Score the entry fairly and strictly.';
    const config = makeConfig(review);
    const messages = buildFallbackMessages(makeInput(config, undefined), DEFAULT_BLOCK);
    const text = systemText(messages);

    const expected = `${config.prompts.systemMessage}\n\n${stripLeadingWhitespace(
      review
    )}\n\nReply with json\n\n${stripLeadingWhitespace(RESPONSE_SCHEMA)}`;
    expect(text).toBe(expected);
  });
});

describe('buildFallbackMessages — rubric injection', () => {
  it('sentinel present + categories → rubric blocks injected, sentinel gone', () => {
    const review = 'Judge the image below.\n\n{{SCORING_RUBRICS}}\n\nBe strict.';
    const config = makeConfig(review);
    const messages = buildFallbackMessages(makeInput(config, CATS), CATS_BLOCK);
    const text = systemText(messages);

    expect(text).not.toContain('{{SCORING_RUBRICS}}');
    expect(text).toContain(RUBRIC.theme);
    expect(text).toContain(RUBRIC.aesthetic);

    const injected = `Judge the image below.\n\n${[RUBRIC.theme, RUBRIC.aesthetic].join(
      '\n\n'
    )}\n\nBe strict.`;
    const expected = `${config.prompts.systemMessage}\n\n${stripLeadingWhitespace(
      injected
    )}\n\nReply with json\n\n${stripLeadingWhitespace(buildCategoryReviewSchema(CATS))}`;
    expect(text).toBe(expected);
  });
});

describe('buildFallbackMessages — default-rubric fallback for the sentinel (Task 9)', () => {
  // A migrated judge prompt carries the sentinel, but a null/empty-category challenge (all current
  // daily/mod challenges) must still resolve it — to the canonical default blocks — while KEEPING the
  // fixed RESPONSE_SCHEMA (lowercase keys). It must NOT switch to the category schema.
  const defaultBlock = DEFAULT_BLOCK;

  it.each<[string, ReviewCategory[] | undefined]>([
    ['null categories', undefined],
    ['empty categories', []],
  ])(
    'sentinel present + %s → default rubric blocks injected, fixed RESPONSE_SCHEMA, no unresolved sentinel',
    (_label, categories) => {
      const review = 'Judge the image below.\n\n{{SCORING_RUBRICS}}\n\nBe strict.';
      const config = makeConfig(review);
      const messages = buildFallbackMessages(makeInput(config, categories), defaultBlock);
      const text = systemText(messages);

      // Sentinel fully resolved — the whole point of Task 9.
      expect(text).not.toContain('{{SCORING_RUBRICS}}');

      // The four canonical default rubric blocks are present.
      expect(text).toContain('THEME SCORING');
      expect(text).toContain('WITTINESS SCORING');
      expect(text).toContain('HUMOR SCORING');
      expect(text).toContain('AESTHETIC SCORING');

      // Injected prompt is byte-exact: sentinel → joined default blocks (theme/wittiness/humor/aesthetic).
      const injected = `Judge the image below.\n\n${defaultBlock}\n\nBe strict.`;
      expect(
        text.startsWith(
          `${config.prompts.systemMessage}\n\n${stripLeadingWhitespace(
            injected
          )}\n\nReply with json\n\n`
        )
      ).toBe(true);

      // Schema stays the FIXED RESPONSE_SCHEMA (lowercase keys) — NOT the category schema.
      expect(text).toContain('"theme": number');
      expect(text).toContain('"wittiness": number');
      expect(text).toContain('"humor": number');
      expect(text).toContain('"aesthetic": number');
    }
  );
});

describe('buildCategoryReviewSchema', () => {
  it('includes the optional aestheticFlaws field', () => {
    const schema = buildCategoryReviewSchema([{ name: 'Theme', criteria: 'fits' }]);
    expect(schema).toContain('"aestheticFlaws"');
  });

  it('still emits a score key per category', () => {
    const schema = buildCategoryReviewSchema([
      { name: 'Theme', criteria: 'fits' },
      { name: 'Aesthetic', criteria: 'looks good' },
    ]);
    expect(schema).toContain('"Theme": number');
    expect(schema).toContain('"Aesthetic": number');
  });
});

describe('caller mapping — parsed judging categories carry key', () => {
  it('maps ChallengeJudgingCategory → { key, name, criteria } that resolves a rubric', () => {
    const parsed = challengeJudgingCategoriesSchema.parse([
      { key: 'theme', weight: 60, label: 'Theme', criteria: 'fits the theme' },
      { key: 'aesthetic', weight: 40, label: 'Aesthetic', criteria: 'looks good' },
    ]);
    // Mirror the caller in daily-challenge-processing.ts.
    const mapped = parsed.map((c) => ({ key: c.key, name: c.label, criteria: c.criteria }));
    expect(mapped.map((c) => c.key)).toEqual(['theme', 'aesthetic']);

    const messages = buildFallbackMessages(
      makeInput(makeConfig('Judge it.\n\n{{SCORING_RUBRICS}}'), mapped),
      CATS_BLOCK
    );
    expect(systemText(messages)).toContain(RUBRIC.theme);
  });
});

describe('buildFallbackMessages — recent winners (anti-sameness)', () => {
  const userText = (messages: ReturnType<typeof buildFallbackMessages>) => {
    const content = messages[1].content as { type: string; text?: string }[];
    return content.find((c) => c.type === 'text')?.text ?? '';
  };
  const ideas = ['A snowman melting down at a desk', 'Gingerbread skyscraper'];

  it('lists the ideas as data after the untrusted-fields preamble and adds the freshness rule', () => {
    const config = makeConfig('Judge. {{SCORING_RUBRICS}}');
    const messages = buildFallbackMessages(
      { ...makeInput(config, CATS), recentWinnerIdeas: ideas },
      CATS_BLOCK
    );

    const text = userText(messages);
    expect(text.indexOf('DATA')).toBeLessThan(text.indexOf('Recent winning ideas'));
    expect(text).toContain(JSON.stringify(ideas));
    expect(systemText(messages)).toContain('FRESHNESS');
  });

  it('leaves both messages unchanged without ideas', () => {
    const config = makeConfig('Judge. {{SCORING_RUBRICS}}');
    const without = buildFallbackMessages(makeInput(config, CATS), CATS_BLOCK);
    const empty = buildFallbackMessages(
      { ...makeInput(config, CATS), recentWinnerIdeas: [] },
      CATS_BLOCK
    );

    expect(empty).toEqual(without);
    expect(systemText(without)).not.toContain('FRESHNESS');
  });
});

describe('buildFallbackMessages — the creator line', () => {
  const userText = (creator?: string) => {
    const content = buildFallbackMessages(
      { ...makeInput(makeConfig('Score it.'), undefined), creator },
      DEFAULT_BLOCK
    ).at(-1)!.content;
    return typeof content === 'string' ? content : JSON.stringify(content);
  };

  it('names the creator when one is given', () => {
    expect(userText('alice')).toContain('Creator: alice');
  });

  it('leaves the line out when judging is blind', () => {
    expect(userText(undefined)).not.toMatch(/Creator|undefined/);
  });
});
