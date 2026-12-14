import { describe, expect, it } from 'vitest';
import {
  impersonationSkeleton,
  listingNameMatchFindings,
  impersonationFingerprint,
  mergeImpersonationIntoSecurityAudit,
  parseModelJudgement,
  protectedTermFindings,
  stripImpersonationRecord,
  type ImpersonationCheckRecord,
  type ImpersonationSubject,
  type OtherListing,
} from '~/server/services/blocks/app-impersonation.logic';
import { agentReviewLane } from '~/shared/utils/agent-review-findings';
import {
  agentSectionFailureMessage,
  isAgentSectionFailureMarker,
} from '~/shared/constants/agent-review-section.constants';

/**
 * The impersonation check's deterministic rules. The brand names here are invented
 * ("Zorblex", "Quaddle"): the real protected-term list is moderator-managed data and never
 * lives in this repo.
 */

const subject = (over: Partial<ImpersonationSubject> = {}): ImpersonationSubject => ({
  name: 'Sketch Helper',
  slug: 'sketch-helper',
  tagline: null,
  description: null,
  forkOfAppBlockId: null,
  forkOfListingId: null,
  owner: null,
  ...over,
});

const other = (over: Partial<OtherListing> & { name: string }): OtherListing => ({
  id: 'apl_other',
  slug: 'other-app',
  appBlockId: 'ab_other',
  ...over,
});

describe('impersonationSkeleton — names that render alike compare equal', () => {
  it.each([
    ['Zorblex Studio', 'zorbiexstudio'],
    ['ZORBLEX-studio', 'zorbiexstudio'],
    ['Z0rb1ex Stud10', 'zorbiexstudio'],
    ['Zörblèx Studio', 'zorbiexstudio'],
    // Fullwidth letters fold through NFKD.
    ['Ｚｏｒｂｌｅｘ Studio', 'zorbiexstudio'],
    // Cyrillic о and е in place of the Latin letters.
    ['Zоrblеx Studio', 'zorbiexstudio'],
    // `rn` reads as `m`, `vv` as `w`.
    ['Quaddle Rnaker', 'quaddiemaker'],
    ['Quaddle VVorks', 'quaddieworks'],
  ])('%s → %s', (input, expected) => {
    expect(impersonationSkeleton(input)).toBe(expected);
  });

  it.each([
    // Greek capitals fold to the Latin capital they look like — BEFORE lowercasing, which would
    // turn Η into η (n), Ν into ν (v) and Υ into υ (u).
    ['ΗΕLLΟ', 'HELLO'],
    ['ΝΟVΑ', 'NOVA'],
    ['ΥΑΚ', 'YAK'],
    ['ΜΑΖΕ', 'MAZE'],
    ['ΒΙΤΡΚΧ', 'BITPKX'],
    // Cyrillic capitals.
    ['АВЕКМНОРСТХ', 'ABEKMHOPCTX'],
    // Lower-case look-alikes outside the Latin block.
    ['zoı', 'zoi'],
    ['ɑpp', 'app'],
    ['ɡame', 'game'],
    ['һello', 'hello'],
    ['ԍame', 'game'],
    ['bօt', 'bot'],
  ])('%s reads as %s', (lookalike, latin) => {
    expect(impersonationSkeleton(lookalike)).toBe(impersonationSkeleton(latin));
  });

  it('a different name stays different', () => {
    expect(impersonationSkeleton('Zorblex Studio')).not.toBe(
      impersonationSkeleton('Zorbit Studio')
    );
  });
});

describe('listingNameMatchFindings (deterministic)', () => {
  it("🔴 another author's app with the same name (after normalisation) fires, at medium", () => {
    const findings = listingNameMatchFindings(
      subject({ name: 'Z0rblex Studio', slug: 'my-studio' }),
      [other({ name: 'Zorblex Studio', slug: 'zorblex-studio' }), other({ name: 'Unrelated' })]
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      severity: 'medium',
      category: 'impersonation',
      check: 'listing-name-match',
    });
    expect(findings[0].evidence).toContain('matched: zorblex-studio');
  });

  it('similar functionality under a different name does not fire', () => {
    expect(
      listingNameMatchFindings(subject({ name: 'Sketch Helper' }), [
        other({ name: 'Drawing Assistant' }),
      ])
    ).toEqual([]);
  });

  it('a structural fork link to the matched app records it at low (not a flag)', () => {
    const byListing = listingNameMatchFindings(
      subject({ name: 'Zorblex Studio', forkOfListingId: 'apl_parent' }),
      [other({ id: 'apl_parent', name: 'Zorblex Studio' })]
    );
    expect(byListing.map((f) => f.severity)).toEqual(['low']);
    const byBlock = listingNameMatchFindings(
      subject({ name: 'Zorblex Studio', forkOfAppBlockId: 'ab_parent' }),
      [other({ appBlockId: 'ab_parent', name: 'Zorblex Studio' })]
    );
    expect(byBlock.map((f) => f.severity)).toEqual(['low']);
  });

  it('a fork link to a DIFFERENT app does not lower the match', () => {
    const findings = listingNameMatchFindings(
      subject({ name: 'Zorblex Studio', forkOfListingId: 'apl_someone_else' }),
      [other({ id: 'apl_parent', name: 'Zorblex Studio' })]
    );
    expect(findings.map((f) => f.severity)).toEqual(['medium']);
  });

  it('🔴 only an IDENTICAL normalised name matches — one character apart does not', () => {
    const o = [other({ name: 'Zorblex Studio' })];
    expect(listingNameMatchFindings(subject({ name: 'Zorblez Studio' }), o)).toEqual([]);
    expect(listingNameMatchFindings(subject({ name: 'Zorblex Studios' }), o)).toEqual([]);
    expect(listingNameMatchFindings(subject({ name: 'zorblex-STUDIO' }), o)).toHaveLength(1);
    // A caller that still passes a near-miss bound gets no fuzzy match: there is no such bound.
    const withStrayBound = listingNameMatchFindings as unknown as (...args: unknown[]) => unknown[];
    expect(withStrayBound(subject({ name: 'Zorblez Studio' }), o, 1)).toEqual([]);
  });

  it("the submission's own slug is never compared with itself", () => {
    expect(
      listingNameMatchFindings(subject({ name: 'Zorblex Studio', slug: 'zorblex-studio' }), [
        other({ name: 'Zorblex Studio', slug: 'zorblex-studio' }),
      ])
    ).toEqual([]);
  });
});

describe('protectedTermFindings (deterministic)', () => {
  const terms = ['Zorblex', 'Quaddle Labs'];

  it('🔴 a protected term in the NAME fires at medium, look-alike spellings included', () => {
    const findings = protectedTermFindings(subject({ name: 'Official Z0rbl3x Tools' }), terms);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ severity: 'medium', check: 'protected-term' });
    expect(findings[0].evidence).toContain('term: Zorblex');
  });

  it('a protected term in the SLUG fires', () => {
    expect(
      protectedTermFindings(subject({ name: 'Tools', slug: 'quaddlelabs-tools' }), terms)
    ).toHaveLength(1);
  });

  it('a mention only in the description does not fire (saying it works WITH a brand is fine)', () => {
    expect(
      protectedTermFindings(
        subject({ name: 'Sketch Helper', description: 'Works with your Zorblex account.' }),
        terms
      )
    ).toEqual([]);
  });

  it('🔴 a listing that calls itself unofficial STILL fires at medium (no declaration exemption)', () => {
    const findings = protectedTermFindings(
      subject({
        name: 'Zorblex Helper',
        tagline: 'An unofficial fan project',
        description: 'Not affiliated with Zorblex Inc.',
      }),
      terms
    );
    expect(findings.map((f) => f.severity)).toEqual(['medium']);
  });

  it('no terms → no findings (the service treats that as a check that did not run)', () => {
    expect(protectedTermFindings(subject({ name: 'Zorblex Helper' }), [])).toEqual([]);
  });
});

describe('parseModelJudgement — malformed model output is an ERROR, never a clear check', () => {
  // A listing whose own name, slug and owner are all distinct from every brand the cases name.
  const judged = subject({
    name: 'Moonlit Palette',
    slug: 'moonlit-palette-app',
    owner: { username: 'inkwell_studio', isOfficialCivitai: false },
  });

  it('normalises severities (unknown → medium), keeps untitled findings with a placeholder, caps the count', () => {
    const backed = { brand: 'Zorblex', quote: 'the Zorblex studio' };
    const r = parseModelJudgement(
      {
        findings: [
          {
            severity: 'HIGH',
            title: 'Uses the Zorblex logo',
            detail: 'Icon is the Zorblex mark',
            ...backed,
          },
          { severity: 'catastrophic', title: 'Odd severity', ...backed },
          { severity: 'low', title: '', ...backed },
          { severity: 'medium', ...backed },
          ...Array.from({ length: 10 }, (_, i) => ({
            severity: 'low',
            title: `extra ${i}`,
            ...backed,
          })),
        ],
      },
      judged
    );
    if (!r.ok) throw new Error('expected ok');
    expect(r.findings.map((f) => f.title)).toEqual([
      'Uses the Zorblex logo',
      'Odd severity',
      'Untitled impersonation finding',
      'Untitled impersonation finding',
      'extra 0',
    ]);
    expect(r.findings.map((f) => f.severity)).toEqual(['high', 'medium', 'low', 'medium', 'low']);
    expect(r.findings.every((f) => f.check === 'model-judgement')).toBe(true);
  });

  it('an empty findings array is a clean answer', () => {
    expect(parseModelJudgement({ findings: [] }, judged)).toEqual({ ok: true, findings: [] });
  });

  it.each([
    [null],
    ['a string'],
    [{}],
    [{ findings: 'none' }],
    [{ findings: { title: 'x' } }],
    [{ findings: ['not an object'] }],
    [{ findings: [null] }],
  ])('🔴 %o → not ok (the check is incomplete)', (judgement) => {
    const r = parseModelJudgement(judgement, judged);
    expect(r.ok).toBe(false);
  });
});

describe('parseModelJudgement — above info ONLY for a named third-party brand with evidence', () => {
  // Pairwise-distinct fixtures: the app's name, slug and owner never equal a brand a case names
  // unless that case is about exactly that equality.
  const owner = { username: 'inkwell_studio', isOfficialCivitai: false };
  const listing = subject({ name: 'Moonlit Palette', slug: 'moonlit-palette-app', owner });
  const one = (finding: Record<string, unknown>, subj: ImpersonationSubject = listing) => {
    const r = parseModelJudgement({ findings: [{ title: 'A finding', ...finding }] }, subj);
    if (!r.ok) throw new Error('expected ok');
    return { severity: r.findings[0].severity, evidence: r.findings[0].evidence };
  };

  it('🔴 a real brand with a quote keeps the model rating, and records brand + quote', () => {
    expect(one({ severity: 'high', brand: 'Zorblex', quote: 'The Zorblex app' })).toEqual({
      severity: 'high',
      evidence: ['check: model-judgement', 'brand: Zorblex', 'quote: The Zorblex app'],
    });
  });

  it('🔴 a real brand backed only by a MEDIA description keeps the model rating', () => {
    expect(
      one({ severity: 'medium', brand: 'Quaddle', quote: null, media: 'Quaddle duck logo' })
    ).toEqual({
      severity: 'medium',
      evidence: ['check: model-judgement', 'brand: Quaddle', 'media: Quaddle duck logo'],
    });
  });

  it('🔴 "info" is a severity the model may give, and it stays info', () => {
    expect(one({ severity: 'info', brand: 'Zorblex', quote: 'The Zorblex app' }).severity).toBe(
      'info'
    );
  });

  it('🔴 a brand with no quote and no media is held at info, saying why', () => {
    expect(one({ severity: 'high', brand: 'Zorblex', quote: null, media: null })).toEqual({
      severity: 'info',
      evidence: [
        'check: model-judgement',
        'brand: Zorblex',
        'held at info (model rated high): no listing text quoted and no media described',
      ],
    });
  });

  it.each([
    ['null', 'NULL'],
    ['Nil', 'none'],
    ['n/a', 'null'],
  ])(
    '🔴 a quote %o and media %o written as "no value" are no evidence: held at info',
    (quote, media) => {
      expect(one({ severity: 'high', brand: 'Zorblex', quote, media })).toEqual({
        severity: 'info',
        evidence: [
          'check: model-judgement',
          'brand: Zorblex',
          'held at info (model rated high): no listing text quoted and no media described',
        ],
      });
    }
  );

  it.each([[undefined], [null], [''], ['null'], ['Null'], ['nil'], ['N/A'], ['none']])(
    '🔴 no named brand (%o) is held at info even with a quote',
    (brand) => {
      expect(one({ severity: 'medium', brand, quote: 'Pro studio for artists' })).toEqual({
        severity: 'info',
        evidence: [
          'check: model-judgement',
          'quote: Pro studio for artists',
          'held at info (model rated medium): no specific real brand or person named',
        ],
      });
    }
  );

  it("🔴 the app's OWN NAME as the brand (look-alike spelling included), text only, rated medium or low: held at info", () => {
    for (const brand of ['Moonlit Palette', 'M00NLIT-palette']) {
      for (const severity of ['medium', 'low'] as const) {
        expect(one({ severity, brand, quote: 'Moonlit Palette' })).toEqual({
          severity: 'info',
          evidence: [
            'check: model-judgement',
            `brand: ${brand}`,
            'quote: Moonlit Palette',
            `held at info (model rated ${severity}): the brand is the app's own name`,
          ],
        });
      }
    }
  });

  it("🔴 an own-name finding the model rates HIGH still flags, capped at medium", () => {
    expect(one({ severity: 'high', brand: 'M00NLIT-palette', quote: 'Moonlit Palette' })).toEqual({
      severity: 'medium',
      evidence: [
        'check: model-judgement',
        'brand: M00NLIT-palette',
        'quote: Moonlit Palette',
        "kept at medium (model rated high): the brand is the app's own name, rated high, or medium with the icon or cover",
      ],
    });
  });

  it("🔴 an own-name finding backed by the icon or cover and rated medium or high flags at medium", () => {
    for (const severity of ['medium', 'high'] as const) {
      expect(
        one({ severity, brand: 'Moonlit Palette', quote: null, media: 'copied logo in the icon' })
      ).toEqual({
        severity: 'medium',
        evidence: [
          'check: model-judgement',
          'brand: Moonlit Palette',
          'media: copied logo in the icon',
          `kept at medium (model rated ${severity}): the brand is the app's own name, rated high, or medium with the icon or cover`,
        ],
      });
    }
  });

  it("🔴 an own-name finding rated LOW stays info even with media: a generic app's own logo cannot escalate", () => {
    expect(
      one({ severity: 'low', brand: 'Moonlit Palette', media: 'the Moonlit Palette logo in the icon' })
    ).toEqual({
      severity: 'info',
      evidence: [
        'check: model-judgement',
        'brand: Moonlit Palette',
        'media: the Moonlit Palette logo in the icon',
        "held at info (model rated low): the brand is the app's own name",
      ],
    });
  });

  it('an own-name finding the model itself rated info stays info', () => {
    expect(
      one({ severity: 'info', brand: 'Moonlit Palette', media: 'the app logo' }).severity
    ).toBe('info');
  });

  it('🔴 a brand and quote in a non-Latin script are evidence, not "no value"', () => {
    expect(one({ severity: 'high', brand: 'ポケモン', quote: 'ポケモン公式アプリ' })).toEqual({
      severity: 'high',
      evidence: ['check: model-judgement', 'brand: ポケモン', 'quote: ポケモン公式アプリ'],
    });
    expect(one({ severity: 'high', brand: 'Pokémon', quote: 'ポケモン公式アプリ' }).severity).toBe(
      'high'
    );
  });

  it("a non-Latin app's own name as the brand is still held at info", () => {
    const own = subject({ name: '星の絵日記', slug: 'star-diary', owner });
    expect(one({ severity: 'medium', brand: '星の絵日記', quote: '星の絵日記' }, own).severity).toBe(
      'info'
    );
  });

  it('🔴 a DIFFERENT non-Latin brand on a non-Latin-named app keeps its rating', () => {
    // Both skeleton to "": without the lower-cased-text fallback they would compare equal and
    // the real brand would be held at info as the app's own name.
    const own = subject({ name: '星の絵日記', slug: 'hoshi-diary', owner });
    expect(one({ severity: 'medium', brand: 'ポケモン', quote: 'ポケモンの日記' }, own)).toEqual({
      severity: 'medium',
      evidence: ['check: model-judgement', 'brand: ポケモン', 'quote: ポケモンの日記'],
    });
  });

  it("🔴 the app's own SLUG as the brand, text only, is held at info", () => {
    expect(
      one({ severity: 'medium', brand: 'moonlit-palette-app', quote: 'moonlit-palette-app' })
        .severity
    ).toBe('info');
  });

  it("🔴 the OWNER's username is NOT an exemption: an account named after a real brand stays flagged", () => {
    // A username is picked at signup, so an account called "disney" selling Disney stories must
    // not get the real brand held at info.
    const brandNamedAccount = subject({
      name: 'Princess Story Time',
      slug: 'princess-story-time',
      owner: { username: 'disney', isOfficialCivitai: false },
    });
    expect(
      one(
        { severity: 'medium', brand: 'Disney', quote: 'Disney Princess Stories' },
        brandNamedAccount
      )
    ).toEqual({
      severity: 'medium',
      evidence: ['check: model-judgement', 'brand: Disney', 'quote: Disney Princess Stories'],
    });
    expect(
      one({ severity: 'high', brand: 'Inkwell Studio', quote: 'by Inkwell Studio' }).severity
    ).toBe('high');
  });

  it('a brand that merely CONTAINS the app name is still a third party', () => {
    expect(one({ severity: 'high', brand: 'Zorblex Moonlit Palette', quote: 'x' }).severity).toBe(
      'high'
    );
  });

  it('🔴 Civitai for a NON-official owner stays flagged — even when the app or account is named with it', () => {
    expect(
      one({ severity: 'high', brand: 'Civitai', quote: 'The official Civitai studio' }).severity
    ).toBe('high');
    const named = subject({
      name: 'Civitai Helper',
      slug: 'civitai-helper',
      owner: { username: 'CivitaiFan', isOfficialCivitai: false },
    });
    expect(
      one({ severity: 'high', brand: 'Civitai Helper', quote: 'Civitai Helper' }, named).severity
    ).toBe('high');
    expect(
      one({ severity: 'medium', brand: 'CivitaiFan', quote: 'by CivitaiFan' }, named).severity
    ).toBe('medium');
  });

  it('🔴 Civitai for the OFFICIAL Civitai owner is its own brand: held at info', () => {
    const official = subject({
      name: 'Glowing Characters',
      slug: 'glowing-characters',
      owner: { username: 'OfficialAccount', isOfficialCivitai: true },
    });
    expect(one({ severity: 'high', brand: 'Civitai', quote: 'Made by Civitai' }, official)).toEqual(
      {
        severity: 'info',
        evidence: [
          'check: model-judgement',
          'brand: Civitai',
          'quote: Made by Civitai',
          "held at info (model rated high): Civitai is the official owner's own brand",
        ],
      }
    );
    // The official owner's exemption covers Civitai, not every other brand.
    expect(
      one({ severity: 'medium', brand: 'Zorblex', quote: 'Zorblex mode' }, official).severity
    ).toBe('medium');
  });

  it('an UNKNOWN severity with a brand and evidence still reads as medium', () => {
    expect(one({ severity: 'catastrophic', brand: 'Zorblex', quote: 'Zorblex' }).severity).toBe(
      'medium'
    );
    expect(one({ brand: 'Zorblex', media: 'Zorblex logo' }).severity).toBe('medium');
  });

  it('an UNKNOWN severity without a brand is held at info', () => {
    expect(one({ severity: 'catastrophic', quote: 'Pro studio' }).severity).toBe('info');
  });

  it('🔴 seam: a held finding leaves the fast lane open; a backed one keeps the row flagged', () => {
    const lane = (findings: unknown[]) => {
      const r = parseModelJudgement({ findings }, listing);
      if (!r.ok) throw new Error('expected ok');
      return agentReviewLane({
        status: 'complete',
        severities: r.findings.map((f) => f.severity),
        overBroad: 0,
        underDeclared: 0,
        inaccurate: 0,
        sectionsOk: true,
        impersonationCheck: 'complete',
        impersonationStale: false,
      }).lane;
    };
    expect(lane([{ severity: 'medium', brand: 'Moonlit Palette', quote: 'Moonlit Palette' }])).toBe(
      'agent-clean'
    );
    expect(lane([{ severity: 'high', brand: 'Moonlit Palette', quote: 'Moonlit Palette' }])).toBe(
      'flagged'
    );
    expect(lane([{ severity: 'high', brand: 'Zorblex', quote: 'Zorblex' }])).toBe('flagged');
  });
});

describe('impersonationFingerprint — what the check looked at', () => {
  const base = {
    name: 'Sketch Helper',
    slug: 'sketch-helper',
    tagline: 'Draw',
    description: 'Draws things',
    iconId: 1,
    coverId: 2,
  };
  it('is stable for the same listing and moves when ANY identity field moves', () => {
    const fp = impersonationFingerprint(base);
    expect(impersonationFingerprint({ ...base })).toBe(fp);
    for (const change of [
      { name: 'Sketch Helper 2' },
      { slug: 'other' },
      { tagline: 'Paint' },
      { description: 'Paints things' },
      { iconId: 3 },
      { coverId: null },
    ]) {
      expect(impersonationFingerprint({ ...base, ...change }), JSON.stringify(change)).not.toBe(fp);
    }
  });
});

describe('security-audit storage', () => {
  const record: ImpersonationCheckRecord = {
    status: 'complete',
    ranAt: '2026-11-10T00:00:00.000Z',
    checks: {
      'listing-name-match': 'clear',
      'protected-term': 'clear',
      'model-judgement': 'clear',
    },
  };
  const finding = protectedTermFindings(subject({ name: 'Zorblex' }), ['Zorblex'])[0];

  it('🔴 a runner-supplied impersonationCheck is stripped (only civitai writes it)', () => {
    expect(
      stripImpersonationRecord({ findings: [], impersonationCheck: { status: 'complete' } })
    ).toEqual({ findings: [] });
    expect(stripImpersonationRecord('dump')).toBe('dump');
    expect(stripImpersonationRecord(null)).toBeNull();
  });

  it("keeps the agent's findings, replaces an earlier run's impersonation findings", () => {
    const agentFinding = { severity: 'low', title: 'console.log left in' };
    const stale = { ...finding, title: 'stale' };
    const merged = mergeImpersonationIntoSecurityAudit(
      { findings: [agentFinding, stale], notes: 'n' },
      [finding],
      record,
      agentSectionFailureMessage
    );
    expect(merged).toEqual({
      findings: [agentFinding, finding],
      notes: 'n',
      impersonationCheck: record,
    });
  });

  it('an agent finding that merely says "impersonation" without a check id is kept', () => {
    const agentOwn = { severity: 'medium', category: 'impersonation', title: 'agent saw it too' };
    const merged = mergeImpersonationIntoSecurityAudit(
      { findings: [agentOwn] },
      [],
      record,
      agentSectionFailureMessage
    );
    expect(merged.findings).toEqual([agentOwn]);
  });

  it.each([null, 'Traceback: runner crashed', ['x']])(
    'a non-object slot (%o) becomes an { error } slot that still reads as a FAILED analysis',
    (slot) => {
      const merged = mergeImpersonationIntoSecurityAudit(
        slot,
        [finding],
        record,
        agentSectionFailureMessage
      );
      expect(isAgentSectionFailureMarker(merged)).toBe(true);
      expect(merged.findings).toEqual([finding]);
      expect(merged.impersonationCheck).toEqual(record);
    }
  );

  it('an { error } slot stays a failure marker after the merge', () => {
    const merged = mergeImpersonationIntoSecurityAudit(
      { error: 'non-json-response' },
      [],
      record,
      agentSectionFailureMessage
    );
    expect(agentSectionFailureMessage(merged)).toBe('non-json-response');
  });
});
