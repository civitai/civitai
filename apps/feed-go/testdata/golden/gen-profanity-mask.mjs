// Writes testdata/golden/profanity-mask/cases.json: what the server's profanity mask
// (src/components/RenderHtml/mask-profanity.ts maskProfanityInHtml, over
// maskProfanityOutsideMarkup and SimpleProfanityFilter.clean) answers, from the app's real code:
//
//   node --import tsx apps/feed-go/testdata/golden/gen-profanity-mask.mjs
//
// (from the repo root, with the repo's node_modules: see README.md).
//
// - `clean`: SimpleProfanityFilter.clean(text) over every input of the Unicode corpus
//   (profanity-unicode/cases.json `corpus.inputs`, referenced by its digest, not copied), under the
//   shipped lists and the managed list (`managedShipped`, what `profanity-managed-list` on enforces
//   with a moderator row). Only the outputs that differ from their input are written, by index.
// - `html`: the service's own maskHtmlWith (maskHtml less its hit counter) over comment-shaped rich text (paragraphs, mentions, links,
//   line breaks, emoji, CJK, confusables, leetspeak, overlapping matches, allowed words, markup
//   spelled in other cases or split across lines), under every list configuration, with maskHtml's
//   answer (`null` when unchanged or empty). `unicodeAllow` (an allow row with entries outside
//   ASCII) is the configuration feed-go hands non-ASCII text back under: `go` records that.
//
// Nothing here is derived from feed-go's output. src/server/__tests__/feed-go-profanity-mask.test.ts
// recomputes every output in the Node the app's tests run on.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = process.cwd();
const mod = async (p) => {
  const m = await import(join(REPO, p));
  return m.default && !Object.keys(m).some((k) => k !== 'default' && k !== 'module.exports')
    ? m.default
    : m;
};
const lib = await mod('src/libs/profanity-simple/index.ts');
const { maskHtmlWith: maskHtml } = await mod('src/components/RenderHtml/mask-profanity.ts');
const { blockedWords, whitelistWords } = await mod(
  'packages/civitai-mod-utils/src/profanity/lists/index.ts'
);
const { managedProfanityEntries } = await mod(
  'packages/civitai-mod-utils/src/profanity/word-rules.ts'
);

const managed = managedProfanityEntries(blockedWords);
if (!managed.enforced) throw new Error('the shipped list is below the managed floor');
const unicodeAllow = [...whitelistWords, 'café', 'naïve', 'ｃｌａｓｓ', 'Kitten'];
// The configurations, as the Go test builds them: `blocked`/`allowed` null is the shipped list.
export const CONFIGS = {
  shipped: { blocked: null, allowed: null },
  managedShipped: { blocked: managed.usable, allowed: null },
  emptyAllow: { blocked: null, allowed: [] },
  unicodeAllow: { blocked: null, allowed: unicodeAllow },
};
const filterFor = (cfg) =>
  lib.createProfanityFilter({
    moderatorBlocklist: cfg.blocked,
    moderatorWhitelist: cfg.allowed,
  });

const mention = (id, label) =>
  `<span data-type="mention" data-id="${id}" data-label="${label}">@${label}</span>`;
const p = (s) => `<p>${s}</p>`;
// Comment-shaped rich text. Profane words are the shipped lists' and obscenity's.
const HTML = [
  '',
  p(''),
  p('nice work, love the colours'),
  p('this is fucking amazing'),
  p('FUCK yes') + p('shit, that is good'),
  p('what the fuuuuuuck'),
  p('f u c k this, fck, fuk, f*ck'),
  p('sh1t and 4ss and b1tch'),
  p('assassin class, classic scunthorpe, cockpit, Dickens'),
  p('motherfucker motherfuckers fuckfuckfuck'),
  p('cumcumcum cum') + p('cumshot'),
  p(`${mention(42, 'alice')} this is shit`),
  p(`${mention(7, 'fuckboy')} hi`),
  p(`hey ${mention(1, 'cum')} cum`),
  `<p>shit<br>shit</p><p><a href="https://example.com/fuck">fuck link</a></p>`,
  `<p><strong>bitch</strong> <em>whore</em> <s>slut</s></p>`,
  `<p>a<span data-type="mention" data-id="3"\n data-label="x">@x\nfuck</span> fuck</p>`,
  `<p><SPAN DATA-TYPE="mention" data-id="5" data-label="shit">@shit</SPAN> shit</p>`,
  `<p><span data-type="MENTION" data-id="5" data-label="shit">@shit</span></p>`,
  `<p>${mention(9, 'bob')} shit</p>`,
  `<p><span data-type="mention" data-id="9" data-label="bob">@bob shit</span> shit</p>`,
  `<p><span data-type="mention" data-id="9" data-label="bob">@bob${'\u2029'}shit</span> shit</p>`,
  `<p><span data-type="mention" data-id="9" data-label="bob">@bob${'\r'}shit</span> shit</p>`,
  `<p><a href="/ü">fuck</a></p>`,
  `<p><ſpan data-type="mention" data-id="9">@shit</ſpan> shit</p>`,
  '<p>unclosed <b tag shit</p>',
  'shit < fuck > bitch',
  'no markup at all, just fuck',
  p('🔥🔥 fucking 🔥 fire 🔥'),
  p('😀fuck😀'),
  p('fu😀ck and f😀uck'),
  p('𝐟𝐮𝐜𝐤 and ｆｕｃｋ and ⓕⓤⓒⓚ'),
  p('fцck and shіt (Cyrillic) and рussy'),
  p('素晴らしい作品です！ fuck'),
  p('这是什么鬼 shit 太棒了'),
  p('정말 멋져요 bitch'),
  p('Это охуенно, fuck'),
  p('café naïve fuck ｃｌａｓｓ'),
  p('Kitten kitten'),
  p('fućk and s​hit'),
  p('� fuck �'),
  p('f u c k shit　shit'),
  p('İstanbul ıdiot Σίσυφος'),
  p('dick dicks dickhead DICK'),
  p('nigger nigga n1gger'),
  p('a'.repeat(300) + ' fuck ' + 'b'.repeat(300)),
  p('fuck '.repeat(40)),
  `<ul><li>fuck</li><li>shit</li></ul><blockquote>bitch</blockquote>`,
  `<p>&lt;fuck&gt; &amp; shit &quot;bitch&quot;</p>`,
  `<p><img src="x" alt="fuck"> shit</p>`,
  p('pornography and porn and pr0n'),
  p('ass hole asshole a s s'),
  p('fu hua, fu xuan and fu'),
];

const configs = {};
for (const [name, cfg] of Object.entries(CONFIGS))
  configs[name] = { ...cfg, filter: filterFor(cfg) };
const nonASCII = (s) => /[^\x00-\x7f]/.test(s);

const html = HTML.map((input) => {
  const out = { input };
  for (const [name, cfg] of Object.entries(configs)) {
    out[name] = maskHtml(input, cfg.filter);
  }
  // feed-go hands back non-ASCII text under an allow entry outside ASCII (list-unicode).
  out.goHandsBackUnicodeAllow = nonASCII(input);
  return out;
});

const corpusFile = join(HERE, 'profanity-unicode/cases.json');
const corpusRaw = JSON.parse(readFileSync(corpusFile, 'utf8')).corpus.inputs;
const digest = createHash('sha256').update(JSON.stringify(corpusRaw)).digest('hex');
const clean = {};
for (const name of ['shipped', 'managedShipped']) {
  const changed = {};
  corpusRaw.forEach((input, i) => {
    const out = configs[name].filter.clean(input);
    if (out !== input) changed[i] = out;
  });
  clean[name] = changed;
}

const DIR = join(HERE, 'profanity-mask');
mkdirSync(DIR, { recursive: true });
writeFileSync(
  join(DIR, 'cases.json'),
  JSON.stringify(
    {
      configs: CONFIGS,
      corpus: { file: 'profanity-unicode/cases.json', count: corpusRaw.length, sha256: digest },
      clean,
      html,
    },
    null,
    1
  ) + '\n'
);
console.log(
  `wrote ${html.length} html cases; clean changed ${Object.values(clean)
    .map((c) => Object.keys(c).length)
    .join('/')} of ${corpusRaw.length}`
);
