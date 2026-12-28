import { describe, expect, it, vi } from 'vitest';
import sanitize from 'sanitize-html';
import {
  readerArticleBody,
  removeBodyMedia,
  servableBodyImageUrls,
  siteImageUuids,
} from '~/server/utils/article-body-media';
import { servableArticleImage } from '~/shared/utils/article-card-image';

const KEPT = '11111111-1111-4111-8111-111111111111';
const HELD = '22222222-2222-4222-8222-222222222222';
const cdn = (path: string) => `https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/${path}`;

const strip = (html: string) => removeBodyMedia(html, { keep: new Set([KEPT]), withheld: [HELD] });

describe('removeBodyMedia', () => {
  it('keeps a servable image and the text around it', () => {
    const src = cdn(`${KEPT}/width=450/x.jpeg`);

    expect(strip(`<p>a</p><img src="${src}" alt="x"><p>b</p>`)).toBe(
      `<p>a</p><img src="${src}" alt="x" /><p>b</p>`
    );
  });

  it('🔴 drops a kept image whose source also names a withheld uuid', () => {
    for (const path of [
      `${KEPT}/original=true/${HELD}.jpeg`,
      `${KEPT}/x.jpeg?${HELD.toUpperCase()}`,
    ]) {
      const out = strip(`<p>a</p><img src="${cdn(path)}">`);
      expect(out.toLowerCase()).not.toContain(HELD);
      expect(out).toBe('<p>a</p>');
    }
  });

  it('🔴 drops a withheld image however its source spells the uuid', () => {
    const encoded = [...HELD].map((c) => `%${c.charCodeAt(0).toString(16)}`).join('');
    const out = removeBodyMedia(
      `<p>a</p><img src="${cdn(`${encoded}/x.jpeg`)}"><edge-media url="${cdn(
        `${encoded}/x.mp4`
      )}"></edge-media>`,
      { withheld: [HELD] }
    );

    expect(out).toBe('<p>a</p>');
  });

  it('🔴 a link to a withheld image keeps its text and loses its href', () => {
    const out = strip(`<p><a href="${cdn(`${HELD}/a.jpeg`)}" rel="ugc">see</a></p>`);

    expect(out).toBe('<p><a rel="ugc">see</a></p>');
  });

  it('leaves a link to anything else alone', () => {
    const html = `<p><a href="${cdn(`${KEPT}/a.jpeg`)}">see</a></p>`;

    expect(strip(html)).toBe(html);
  });

  it('🔴 without `keep`, drops only withheld media and leaves unlinked images', () => {
    const other = cdn('33333333-3333-4333-8333-333333333333/x.jpeg');
    const out = removeBodyMedia(
      `<img src="${cdn(
        `${HELD}/x.jpeg`
      )}"><edge-media url="${HELD}"></edge-media><img src="${other}">`,
      { withheld: [HELD] }
    );

    expect(out).toBe(`<img src="${other}" />`);
  });

  it('keeps a servable video given by its full url', () => {
    const html = `<edge-media url="${cdn(`${KEPT}/x.mp4`)}"></edge-media>`;

    expect(strip(html)).toBe(html);
  });

  it('leaves other links and sources as stored', () => {
    const html = `<p><a href="civitai://models/1">m</a></p>`;

    expect(strip(html)).toBe(html);
  });

  it('an empty withheld entry withholds nothing', () => {
    const html = `<img src="${cdn(`${KEPT}/x.jpeg`)}" /><p><a href="https://example.com">x</a></p>`;

    expect(removeBodyMedia(html, { keep: new Set([KEPT]), withheld: [''] })).toBe(html);
  });

  it('🔴 drops an edge-media whose url names no uuid, even with nothing withheld', () => {
    const out = removeBodyMedia(`<p>a</p><edge-media url="not-a-uuid"></edge-media>`, {
      withheld: [],
    });

    expect(out).toBe('<p>a</p>');
  });

  it('🔴 given keepSiteMedia, drops site media outside it and leaves other hosts alone', () => {
    const kept = `<img src="${cdn(`${KEPT}/x.jpeg`)}" />`;
    const external = `<img src="https://example.com/${HELD}.png" />`;
    const out = removeBodyMedia(
      `${kept}<img src="${cdn(`${HELD}/x.jpeg`)}" />${external}` +
        `<edge-media url="${KEPT}"></edge-media><edge-media url="${HELD}"></edge-media>`,
      { keepSiteMedia: new Set([KEPT]), withheld: [] }
    );

    expect(out).toBe(`${kept}${external}<edge-media url="${KEPT}"></edge-media>`);
  });

  it('🔴 still reads an edge-media the quick check cannot', () => {
    for (const tag of [
      `<edge-media type="a>b" url="not-a-uuid"></edge-media>`,
      `<edge-media url='not-a-uuid'></edge-media>`,
      `<edge-media data-url="${KEPT}" url="not-a-uuid"></edge-media>`,
    ])
      expect(
        removeBodyMedia(`<p>a</p>${tag}`, { keepSiteMedia: new Set([KEPT]), withheld: [] })
      ).toBe('<p>a</p>');
  });

  it('🔴 drops a site image whose tag ends past where a plain scan reads it', () => {
    const decoy = cdn(`${KEPT}/x.jpeg`);
    const src = cdn(`${HELD}/x.jpeg`);
    for (const tag of [
      `<img alt=' src="${decoy}">' src="${src}">`,
      `<img src="${decoy}" alt="x>" src="${src}">`,
      `<edge-media type=' url="${KEPT}">' url="${HELD}"></edge-media>`,
    ])
      expect(
        removeBodyMedia(`<p>a</p>${tag}`, { keepSiteMedia: new Set([KEPT]), withheld: [] })
      ).not.toContain(HELD);
  });

  it('returns a body with nothing to remove as stored', () => {
    const html = `<p>a<br /></p><edge-media url="${KEPT}" type="video"></edge-media><img src="${cdn(
      `${KEPT}/x.jpeg`
    )}" />`;

    expect(removeBodyMedia(html, { keepSiteMedia: new Set([KEPT]), withheld: [] })).toBe(html);
  });

  it('🔴 given keepSiteMedia, reads every spelling of a site image the quick check cannot', () => {
    const site = (uuid: string) => cdn(`${uuid}/x.jpeg`);
    for (const tag of [
      `<img src="${site(KEPT)}" src="${site(HELD)}">`,
      `<img src="${site(HELD)}?a=1&amp;b=2">`,
      `<img src='${site(HELD)}'>`,
      `<img src=${site(HELD)}>`,
      `<IMG SRC="${site(HELD)}">`,
      `<img alt="src=x" src="${site(HELD)}">`,
    ])
      expect(
        removeBodyMedia(`<p>a</p>${tag}`, { keepSiteMedia: new Set([KEPT]), withheld: [] }),
        tag
      ).not.toContain(HELD);
  });

  const HOST = 'image.civitai.com';
  const PATH = `xG1nkqKTMzGDvpLrqFT7WA/${HELD}/x.jpeg`;
  it.each([
    ['protocol-relative', `//${HOST}/${PATH}`],
    ['protocol-relative, slashes entity-encoded', `&#47;&#47;${HOST}/${PATH}`],
    ['root-relative', `/${PATH}`],
    ['trailing-dot host', `https://${HOST}./${PATH}`],
    ['upper-case scheme and host', `HTTPS://IMAGE.CIVITAI.COM/${PATH}`],
    ['uuid in a later segment', `https://${HOST}/a/b/${HELD}/x.jpeg`],
    ['uuid with an extension', `https://${HOST}/xG1nkqKTMzGDvpLrqFT7WA/${HELD}.jpeg`],
    ['uuid then an encoded slash', `https://${HOST}/xG1nkqKTMzGDvpLrqFT7WA/${HELD}%2Fx.jpeg`],
    ['a percent-encoded uuid character', `https://${HOST}/a/${HELD.replace('-', '%2D')}/x.jpeg`],
    ['bare uuid', HELD],
    ['on a sibling site domain', `https://image.civitai.red/${PATH}`],
    ['on a sibling site apex', `https://civitai.green/${PATH}`],
    ['served uuid with a kept uuid as the filename', `https://${HOST}/h/${HELD}/${KEPT}.jpeg`],
    ['a kept uuid hiding an encoded path', `https://${HOST}/h/${KEPT}%2F..%2F..%2Fh%2F${HELD}/w`],
    [
      'a kept uuid hiding a double-encoded path',
      `https://${HOST}/h/${KEPT}%252F..%252F..%252Fh%252F${HELD}/w`,
    ],
    [
      'a kept uuid before a dot segment only decoding shows',
      `https://${HOST}/h/${KEPT}/%252e%252e/${HELD}/w`,
    ],
    ['a kept uuid before a malformed escape', `https://${HOST}/h/${KEPT}/%zz/%252e%252e/${HELD}/w`],
    [
      'a kept uuid before a backslash only decoding shows',
      `https://${HOST}/h/${KEPT}/..%255C${HELD}/w`,
    ],
    ['a kept uuid after an empty segment', `https://${HOST}//${HELD}/${KEPT}/w`],
    [
      'a kept uuid as the filename after a served uuid with an encoded character',
      `https://${HOST}/h/${HELD.replace('-4', '-%34')}/${KEPT}.jpeg`,
    ],
    [
      'a kept uuid as the filename after a double-encoded served uuid',
      `https://${HOST}/h/${HELD.replace('-', '%252D')}/${KEPT}.jpeg`,
    ],
  ])('🔴 given keepSiteMedia, drops a site image spelled %s', (_, src) => {
    expect(
      removeBodyMedia(`<p>a</p><img src="${src}">`, {
        keepSiteMedia: new Set([KEPT]),
        withheld: [],
      })
    ).toBe('<p>a</p>');
  });

  it('keeps a site image with no uuid, and one on another host naming a uuid', () => {
    for (const img of [
      '<img src="/images/logo.png" />',
      `<img src="https://example.com/${HELD}.png" />`,
    ])
      expect(removeBodyMedia(img, { keepSiteMedia: new Set([KEPT]), withheld: [] })).toBe(img);
  });

  it('keeps a plain kept site image with a variant', () => {
    const img = `<img src="https://image.civitai.com/h/${KEPT}/width=450" />`;
    expect(removeBodyMedia(img, { keepSiteMedia: new Set([KEPT]), withheld: [] })).toBe(img);
  });

  it('keeps a kept site image whose filename names another uuid', () => {
    const img = `<img src="${cdn(`${KEPT}/width=450/${HELD}.jpeg`)}" />`;
    expect(removeBodyMedia(img, { keepSiteMedia: new Set([KEPT]), withheld: [] })).toBe(img);
  });

  it('keeps a site image whose uuid differs from the kept url only in case', () => {
    const lower = 'abcdef12-3456-4789-8abc-def123456789';
    const img = `<img src="${cdn(`${lower.toUpperCase()}/x.jpeg`)}" />`;
    expect(removeBodyMedia(img, { keepSiteMedia: new Set([lower]), withheld: [] })).toBe(img);
  });

  it('removes media without warning, passing script and style through unchanged', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const out = strip(
        `<p>a</p><img src="${cdn(`${HELD}/x.jpeg`)}"><script>alert(1)</script><style>p{}</style>`
      );
      expect(out).toBe('<p>a</p><script>alert(1)</script><style>p{}</style>');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('changes nothing when nothing is withheld and nothing is kept', () => {
    const html = `<img src="${cdn(`${HELD}/x.jpeg`)}" />`;

    expect(removeBodyMedia(html, { withheld: [] })).toBe(html);
  });
});

describe('what a reader is served of a body image', () => {
  const MISSING = '33333333-3333-4333-8333-333333333333';
  const image = (ingestion: string) => ({
    id: 1,
    url: MISSING,
    ingestion: ingestion as 'Scanned',
    nsfwLevel: 1,
    needsReview: null,
    tosViolation: false,
    blockedFor: null,
    modelRestricted: false,
    minor: false,
  });
  const body = `<p>a</p><img src="${cdn(
    `${MISSING}/x.jpeg`
  )}"><edge-media url="${MISSING}"></edge-media>`;

  // An article with a missing image goes public, so its url must never reach a reader before the
  // image itself is Scanned.
  it.each(['NotFound', 'Error', 'Pending', 'Rescan', 'Blocked'])(
    '🔴 never serves an image at %s',
    (ingestion) => {
      const served = readerArticleBody(body, [image(ingestion)], new Set());

      expect(served.kept).toEqual([]);
      expect(served.content).toBe('<p>a</p>');
      expect(servableBodyImageUrls([image(ingestion)], 1).size).toBe(0);
      expect(servableArticleImage(image(ingestion))).toBeNull();
    }
  );

  it('serves the same image once it is Scanned', () => {
    const served = readerArticleBody(body, [image('Scanned')], new Set());

    expect(served.kept).toHaveLength(1);
    expect(served.content).toContain(MISSING);
    expect(servableBodyImageUrls([image('Scanned')], 1)).toEqual(new Set([MISSING]));
  });
});

describe('a reader is served only the site images linked to the article', () => {
  const LINKED = '44444444-4444-4444-8444-444444444444';
  const OTHERS = '55555555-5555-4555-8555-555555555555';
  const ROWLESS = '66666666-6666-4666-8666-666666666666';
  const linked = {
    id: 4,
    url: LINKED,
    ingestion: 'Scanned' as const,
    nsfwLevel: 1,
    needsReview: null,
    tosViolation: false,
    blockedFor: null,
    modelRestricted: false,
    minor: false,
    userId: 1,
  };
  const img = (uuid: string) => `<img src="${cdn(`${uuid}/width=450/x.jpeg`)}" />`;
  // As `getBodyUrlsWithRows` answers: the unlinked body uuids that have a row.
  const rowUrls = new Set([OTHERS]);
  const serve = (html: string) =>
    readerArticleBody(html, [linked], new Set(), { rowUrls, ownerId: linked.userId }).content;

  it('🔴 drops a site image whose row is not linked to the article', () => {
    expect(serve(`<p>a</p>${img(OTHERS)}<p>b</p>`)).toBe('<p>a</p><p>b</p>');
    expect(serve(img(OTHERS.toUpperCase()))).toBe('');
    expect(serve(`<edge-media url="${OTHERS}"></edge-media>`)).toBe('');
  });

  it('keeps a linked servable site image', () => {
    expect(serve(`<p>a</p>${img(LINKED)}`)).toBe(`<p>a</p>${img(LINKED)}`);
  });

  // Changed in civitai/civitai#11366.
  it('🔴 drops a site image with no row at all', () => {
    expect(serve(`<p>a</p>${img(ROWLESS)}<p>b</p>`)).toBe('<p>a</p><p>b</p>');
    expect(serve(`<img src="${ROWLESS}">`)).toBe('');
  });

  it('keeps an image from another host', () => {
    const external = `<img src="https://example.com/${ROWLESS}.png" />`;
    expect(serve(`<p>a</p>${external}`)).toBe(`<p>a</p>${external}`);
  });

  it("🔴 drops a linked row that is not the author's", () => {
    const others = { ...linked, userId: 2 };
    expect(
      readerArticleBody(img(LINKED), [others], new Set(), { rowUrls, ownerId: 1 }).content
    ).toBe('');
  });

  it('🔴 drops an unlinked row however its source spells it', () => {
    expect(serve(`<img src="https://example.com/${OTHERS}.png" />`)).toBe('');
  });

  describe('a link to a site image', () => {
    const link = (href: string) => `<p><a href="${href}" target="_blank">see</a></p>`;
    const asText = '<p><a target="_blank">see</a></p>';

    it('🔴 is shown as text when the image has no row', () => {
      expect(serve(link(cdn(`${ROWLESS}/original=true/x.jpeg`)))).toBe(asText);
      expect(serve(link(cdn(`${ROWLESS.toUpperCase()}/original=true/x.jpeg`)))).toBe(asText);
    });

    it('🔴 is shown as text when its path spells the image so only a decoder reads it', () => {
      expect(serve(link(cdn(`${ROWLESS}%2fx/original=true/x.jpeg`)))).toBe(asText);
    });

    it('🔴 is shown as text on every site image host an img is read on', () => {
      for (const host of [
        'https://s3.us-east-1.wasabisys.com/civitai-media',
        'https://civitai-prod.s3.amazonaws.com',
        'https://media.civitai.com',
      ])
        expect(serve(link(`${host}/${ROWLESS}/x.jpeg`))).toBe(asText);
    });

    it('🔴 is shown as text however the tag hides its href from a plain scan', () => {
      const src = cdn(`${ROWLESS}/original=true/x.jpeg`);
      for (const tag of [
        `<a title=">" href="${src}">`,
        `<a href='${src}'>`,
        `<a href="${src}&amp;x=1">`,
        `<a href="${cdn(`${LINKED}/x.jpeg`)}" href="${src}">`,
        `<a title=' href="${cdn(`${LINKED}/x.jpeg`)}">' href="${src}">`,
        `<a href="${cdn(`${LINKED}/x.jpeg`)}" title="x>" href="${src}">`,
      ])
        for (const rows of [rowUrls, new Set<string>()])
          expect(
            readerArticleBody(`<p>${tag}see</a></p>`, [linked], new Set(), { rowUrls: rows })
              .content
          ).not.toContain(ROWLESS);
    });

    it('🔴 is shown as text when it names a kept image and one not kept', () => {
      expect(serve(link(cdn(`${LINKED}%2f${ROWLESS}/x.jpeg`)))).toBe(asText);
    });

    it('keeps its href when it shows a linked servable image', () => {
      const href = cdn(`${LINKED}/original=true/x.jpeg`);
      expect(serve(link(href))).toBe(link(href));
    });

    it('🔴 is shown as text once the linked image row is deleted', () => {
      const href = cdn(`${LINKED}/original=true/x.jpeg`);
      expect(readerArticleBody(link(href), [], new Set(), { ownerId: 1 }).content).toBe(asText);
    });

    it('keeps an href on another host, or on the CDN naming no image', () => {
      const external = link(`https://example.com/${ROWLESS}`);
      expect(serve(external)).toBe(external);
      const page = link('https://civitai.com/articles/1');
      expect(serve(page)).toBe(page);
      const account = link(cdn(''));
      expect(serve(account)).toBe(account);
    });

    it("keeps the href in the owner's view", () => {
      const html = link(cdn(`${ROWLESS}/original=true/x.jpeg`));
      expect(removeBodyMedia(html, { withheld: [], keepSiteMedia: new Set([LINKED]) })).toBe(html);
    });
  });
});

describe('what a reader is served is decided by the parse alone', () => {
  const LINKED = '44444444-4444-4444-8444-444444444444';
  const ROWLESS = '66666666-6666-4666-8666-666666666666';
  const linked = {
    id: 4,
    url: LINKED,
    ingestion: 'Scanned' as const,
    nsfwLevel: 1,
    needsReview: null,
    tosViolation: false,
    blockedFor: null,
    modelRestricted: false,
    minor: false,
    userId: 1,
  };
  const k = cdn(`${LINKED}/x.jpeg`);
  const b = cdn(`${ROWLESS}/x.jpeg`);
  /** Tags whose kept-looking spelling a scan of the HTML could read while the parser reads another. */
  const decoys = (tag: string, attr: string, kept: string, bad: string) => [
    `<${tag} title=" ${attr}="${kept}" title=">x" ${attr}="${bad}">`,
    `<${tag} x=a"b\v${attr}="${kept}" y=">" ${attr}="${bad}">`,
    `<${tag} x=a"b\u00a0${attr}="${kept}" y=">" ${attr}="${bad}">`,
    `<${tag} title=' ${attr}="${kept}">' ${attr}="${bad}">`,
    `<${tag.toUpperCase()} ${attr.toUpperCase()}='${bad}'>`,
    `<${tag}/${attr}="${bad}">`,
  ];
  const corpus = [
    ...decoys('a', 'href', k, b).map((tag) => `<p>${tag}see</a></p>`),
    ...decoys('img', 'src', k, b),
    ...decoys('edge-media', 'url', LINKED, ROWLESS).map((tag) => `${tag}</edge-media>`),
  ];
  /** Every site uuid the parser reads in a link, image or edge-media of `html`. */
  const parsedUuids = (html: string) => {
    const uuids = new Set<string>();
    const read = (value: string | undefined) =>
      siteImageUuids(value ?? '').forEach((uuid) => uuids.add(uuid));
    sanitize(html, {
      allowedTags: false,
      allowedAttributes: false,
      allowVulnerableTags: true,
      allowedSchemesAppliedToAttributes: [],
      transformTags: {
        a: (tagName, attribs) => (read(attribs.href), { tagName, attribs }),
        img: (tagName, attribs) => (read(attribs.src), { tagName, attribs }),
        'edge-media': (tagName, attribs) => {
          if (attribs.url) uuids.add(attribs.url.toLowerCase());
          return { tagName, attribs };
        },
      },
    });
    return [...uuids];
  };

  it.each(corpus)('🔴 serves only the kept image the parser reads in %s', (html) => {
    expect(parsedUuids(html)).toContain(ROWLESS);
    const served = readerArticleBody(html, [linked], new Set(), { ownerId: 1 }).content;
    expect(parsedUuids(served).filter((uuid) => uuid !== LINKED)).toEqual([]);
  });

  it('keeps the kept image in a link, an img and an edge-media', () => {
    const html = `<p><a href="${k}">kept</a><img src="${k}"><edge-media url="${LINKED}"></edge-media></p>`;
    const served = readerArticleBody(html, [linked], new Set(), { ownerId: 1 }).content;
    expect(served).toContain(`href="${k}"`);
    expect(served).toContain(`src="${k}"`);
    expect(served).toContain(`url="${LINKED}"`);
  });
});

describe('withholding many keys', () => {
  it('🔴 costs one scan per source, not one per withheld key', () => {
    const key = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
    const keys = Array.from({ length: 10_000 }, (_, i) => key(i));
    const links = '<a href="https://example.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">x</a>'.repeat(
      10_000
    );
    const started = performance.now();
    removeBodyMedia(`${links}<img src="${cdn(`${key(7)}/x.jpeg`)}">`, { withheld: keys });
    // A scan per key takes several seconds here; one per source, tens of milliseconds.
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
