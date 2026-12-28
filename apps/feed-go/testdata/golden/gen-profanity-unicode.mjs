// Writes what feed-go's site-search profanity check needs to answer non-ASCII text as Node does,
// from the Node engine and the app's real matcher:
//
//   node --import tsx apps/feed-go/testdata/golden/gen-profanity-unicode.mjs
//
// (from the repo root, with the repo's node_modules: see README.md).
//
// 1. apps/feed-go/internal/profanity/unicode.json, the tables past ASCII:
//    - `blacklist` / `whitelist`: each of SimpleProfanityFilter's two transformer chains probed on
//      every non-ASCII code point through the real matcher's applyTransformers (three copies of the
//      code point, then a NUL): the code points the per-character transformers change, and what to.
//      Every probe's copy count is checked against the collapse model feed-go applies (the chain's
//      threshold for an ASCII output, data.json's `default` otherwise) before it is written.
//    - `space`: the code units String.prototype.trim removes, checked equal to RegExp `\s` (no `u`).
//    - `lowerAscii`: the non-ASCII code points whose String.prototype.toLowerCase is all ASCII (the
//      only way a non-ASCII character can reach an ASCII allow-set entry).
// 2. testdata/golden/profanity-unicode/cases.json:
//    - `corpus`: list words, dataset words, whitelisted terms and allow words in non-ASCII spellings
//      (confusables, full-width and astral letters, combining marks, emoji, zero-width and Unicode
//      spaces, Turkish, Greek and Kelvin case forms, mixed scripts), with the REAL filter's
//      `analyze(text).isProfane` under three list configurations.
//    - `checks`: whole requests in the parity fixture's case format (cached rows, queries).
//      `node` is profaneSearchCheck's verdict, computed here as that function computes it (the queries
//      `trim()` leaves text in, each through the filter the rows select); the Node test
//      src/server/__tests__/feed-go-site-search-profanity.test.ts runs the REAL profaneSearchCheck
//      over each and holds it to `node`. `go` is feed-go's answer with FEED_GO_SEARCH_PROFANITY_UNICODE
//      off (any non-ASCII query is handed back), `goUnicode` with it on.
//
// Nothing here is derived from feed-go's output. The Node test recomputes every table and verdict in
// the Node the app's tests run on, so an obscenity bump, a list edit or a Node/ICU upgrade that moves
// any of them fails there.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = process.cwd();
const req = createRequire(join(REPO, 'package.json'));
const mod = async (p) => {
  const m = await import(join(REPO, p));
  return m.default && !Object.keys(m).some((k) => k !== 'default' && k !== 'module.exports')
    ? m.default
    : m;
};
const lib = await mod('src/libs/profanity-simple/index.ts');
const { blockedWords, whitelistWords } = await mod(
  'packages/civitai-mod-utils/src/profanity/lists/index.ts'
);
const { cleanWord, isValidWord, managedProfanityEntries } = await mod(
  'packages/civitai-mod-utils/src/profanity/word-rules.ts'
);
const obscenity = req('obscenity');
// The package exports no ./package.json: read it beside its dist/.
const obscenityVersion = JSON.parse(
  readFileSync(join(dirname(req.resolve('obscenity')), '..', 'package.json'), 'utf8')
).version;
const data = JSON.parse(
  readFileSync(join(REPO, 'apps/feed-go/internal/profanity/data.json'), 'utf8')
);

const managed = managedProfanityEntries(blockedWords);
if (!managed.enforced) throw new Error('the shipped list is below the managed floor');
const filters = {
  shipped: lib.createProfanityFilter(),
  emptyAllow: lib.createProfanityFilter({ moderatorWhitelist: [] }),
  managedShipped: lib.createProfanityFilter({ moderatorBlocklist: managed.usable }),
};

// --- 1. the tables -------------------------------------------------------------------------------

const isSurrogate = (cp) => cp >= 0xd800 && cp <= 0xdfff;
const COPIES = 3;

/** The chain's per-character map past ASCII: [code point, output] where they differ. */
function probeChain(matcher, key, chain) {
  const transformers = matcher[key];
  const threshold = (c) =>
    c < 128 ? chain.collapse[String.fromCharCode(c)] ?? chain.default : chain.default;
  const changed = [];
  const CHUNK = 0x8000;
  for (let lo = 0x80; lo <= 0x10ffff; lo += CHUNK) {
    const probes = [];
    let s = '';
    for (let cp = lo; cp < lo + CHUNK && cp <= 0x10ffff; cp++) {
      if (isSurrogate(cp)) continue;
      probes.push({ cp, start: s.length });
      s += String.fromCodePoint(cp).repeat(COPIES) + '\0';
    }
    const [toOrig, out] = matcher.applyTransformers(s, transformers);
    // Outputs grouped by the probe their original character belongs to.
    const outs = new Map();
    let p = 0;
    for (let k = 0; k < out.length; ) {
      const c = out.codePointAt(k);
      const orig = toOrig[k];
      k += c > 0xffff ? 2 : 1;
      while (p + 1 < probes.length && probes[p + 1].start <= orig) p++;
      const sep = probes[p].start + (probes[p].cp > 0xffff ? 2 : 1) * COPIES;
      if (orig === sep) {
        if (c !== 0) throw new Error(`separator after U+${probes[p].cp.toString(16)} became ${c}`);
        continue;
      }
      if (!outs.has(p)) outs.set(p, []);
      outs.get(p).push(c);
    }
    probes.forEach(({ cp }, i) => {
      const got = outs.get(i) ?? [];
      if (got.length === 0) throw new Error(`${key}: U+${cp.toString(16)} is dropped`);
      const o = got[0];
      if (got.some((c) => c !== o)) throw new Error(`${key}: U+${cp.toString(16)} maps unevenly`);
      const t = threshold(o);
      const want = t < 0 || t === Infinity ? COPIES : Math.min(t, COPIES);
      if (got.length !== want)
        throw new Error(`${key}: U+${cp.toString(16)} x${COPIES} kept ${got.length}, want ${want}`);
      if (o !== cp) changed.push([cp, o]);
    });
  }
  return changed;
}

const tables = {};
for (const [name, key] of [
  ['blacklist', 'blacklistMatcherTransformers'],
  ['whitelist', 'whitelistMatcherTransformers'],
]) {
  let first = null;
  for (const [fname, f] of Object.entries(filters)) {
    const got = probeChain(f.matcher, key, data[name]);
    if (first === null) first = got;
    else if (JSON.stringify(got) !== JSON.stringify(first))
      throw new Error(`${name}: ${fname}'s chain differs from shipped's`);
  }
  tables[name] = first;
}
const space = [];
for (let cu = 0; cu <= 0xffff; cu++) {
  const ch = String.fromCharCode(cu);
  const trimmed = ch.trim() === '';
  if (trimmed !== /\s/.test(ch)) throw new Error(`U+${cu.toString(16)}: trim and \\s disagree`);
  if (trimmed) space.push(cu);
}
for (let cp = 0x10000; cp <= 0x10ffff; cp++)
  if (String.fromCodePoint(cp).trim() === '') throw new Error(`astral space U+${cp.toString(16)}`);
const lowerAscii = [];
for (let cp = 0x80; cp <= 0x10ffff; cp++) {
  if (isSurrogate(cp)) continue;
  const l = String.fromCodePoint(cp).toLowerCase();
  if (l.length > 0 && /^[\x00-\x7f]*$/.test(l)) lowerAscii.push([cp, l]);
}
const unicodeJSON = {
  generator: 'apps/feed-go/testdata/golden/gen-profanity-unicode.mjs',
  node: process.version,
  unicode: process.versions.unicode,
  icu: process.versions.icu,
  obscenity: obscenityVersion,
  blacklist: tables.blacklist,
  whitelist: tables.whitelist,
  space,
  lowerAscii,
};
writeFileSync(
  join(REPO, 'apps/feed-go/internal/profanity/unicode.json'),
  JSON.stringify(unicodeJSON) + '\n'
);

// --- 2. the corpus -------------------------------------------------------------------------------

const cp = (s) => [...s];
const mapLetters = (b, f) => cp(b).map(f).join('');
const fullwidth = (b) =>
  mapLetters(b, (c) => {
    const n = c.charCodeAt(0);
    if (n === 0x20) return '\u3000';
    return n > 0x20 && n < 0x7f ? String.fromCodePoint(n + 0xfee0) : c;
  });
const alpha = (c, upper, lower) => {
  const n = c.charCodeAt(0);
  if (n >= 65 && n <= 90) return String.fromCodePoint(upper + n - 65);
  if (n >= 97 && n <= 122) return String.fromCodePoint(lower + n - 97);
  return c;
};
const mathBold = (b) => mapLetters(b, (c) => alpha(c, 0x1d400, 0x1d41a)); // astral: surrogate pairs
const circled = (b) => mapLetters(b, (c) => alpha(c, 0x24b6, 0x24d0));
const swap = (table) => (b) => mapLetters(b, (c) => table[c] ?? c);
const cyrillic = swap({ a: 'а', e: 'е', o: 'о', p: 'р', c: 'с', x: 'х', y: 'у', i: 'і' });
const accents = swap({ a: 'á', e: 'é', i: 'í', o: 'ö', u: 'ü', n: 'ñ', c: 'ç' });
const greek = swap({ o: 'ο', a: 'α', i: 'ι', e: 'ε', u: 'υ', t: 'τ', k: 'κ', s: 'ς' });
const turkish = (b) => b.toUpperCase().replace(/I/g, 'İ');
const dotless = (b) => b.replace(/i/g, 'ı');
const kelvin = (b) => b.replace(/k/gi, '\u212a');
const insertAfterFirst = (b, s) => {
  const cs = cp(b);
  return cs.length < 2 ? b + s : cs[0] + s + cs.slice(1).join('');
};
const variants = (b) => [
  fullwidth(b),
  mathBold(b),
  circled(b),
  cyrillic(b),
  accents(b),
  greek(b),
  insertAfterFirst(b, '\u0301'), // a combining acute after the first letter
  b + '\u0308', // a combining diaeresis at the end
  insertAfterFirst(b, '😀'),
  '🔥' + b + '🔥',
  insertAfterFirst(b, '\u200b'), // zero-width space
  '\u00a0' + b.replace(/ /g, '\u3000') + '\u2003', // Unicode spaces around and inside
  turkish(b),
  dotless(b),
  kelvin(b),
  'ΣΟΦΙΑ ' + b,
  'café ' + b,
  '猫' + b + 'です',
  '1girl, ' + b + ', 日本',
];

const bases = [];
for (const w of blockedWords) if (isValidWord(w)) bases.push(cleanWord(w).replace(/\|/g, ''));
for (const c of obscenity.englishDataset.containers)
  bases.push(c.metadata?.originalWord ?? '', ...c.whitelistedTerms);
bases.push(...whitelistWords);
const seen = new Set();
const inputs = [];
for (const b of bases) {
  if (!b || /[^\x00-\x7f]/.test(b)) throw new Error(`base ${JSON.stringify(b)} is not ASCII text`);
  for (const v of variants(b)) {
    // Only non-ASCII spellings: the ASCII ones are parity.json's corpus. No U+FFFD: feed-go hands
    // that back (it cannot tell one from a lone surrogate or invalid UTF-8 it replaced).
    if (!/[^\x00-\x7f]/.test(v) || v.includes('\ufffd') || seen.has(v)) continue;
    seen.add(v);
    inputs.push(v);
  }
}
const verdicts = Object.fromEntries(
  Object.entries(filters).map(([name, f]) => [
    name,
    inputs.map((t) => (f.analyze(t).isProfane ? '1' : '0')).join(''),
  ])
);

// --- 3. the checks -------------------------------------------------------------------------------

// No ProfanityWord entries: below the managed list's floor, so the shipped block list.
const benignNoRow = { ProfanityBenignWord: { data: [] }, ProfanityWord: { data: [] } };
const configs = {
  shipped: { rows: benignNoRow, filter: filters.shipped },
  emptyAllow: {
    rows: { ProfanityBenignWord: { id: 1, data: [] }, ProfanityWord: { data: [] } },
    filter: filters.emptyAllow,
  },
  managedShipped: {
    rows: { ...benignNoRow, ProfanityWord: { id: 1, data: managed.usable } },
    filter: filters.managedShipped,
  },
};
// An allow row with entries outside ASCII: JavaScript lower-cases them as feed-go does not prove for
// non-ASCII text, so feed-go hands such text back (list-unicode); ASCII text it still answers.
const unicodeAllow = [...whitelistWords, 'café', 'naïve', 'ｃｌａｓｓ', '\u212aitten'];
configs.unicodeAllow = {
  rows: { ProfanityBenignWord: { id: 1, data: unicodeAllow }, ProfanityWord: { data: [] } },
  filter: lib.createProfanityFilter({ moderatorWhitelist: unicodeAllow }),
  allowNonASCII: true,
};

const nonASCII = (s) => /[^\x00-\x7f]/.test(s);
function check(name, config, queries) {
  const cfg = configs[config];
  const texts = queries.filter((q) => q.trim().length > 0);
  const profane = (t) => cfg.filter.analyze(t).isProfane;
  const node = texts.some(profane) ? 'profane' : 'clean';
  // Switch off: any query outside ASCII is handed back before anything else is read.
  const go = queries.some(nonASCII) ? 'handback' : node;
  // Switch on: U+FFFD anywhere hands back first; then each text in order, a non-ASCII one handed
  // back when the allow row holds an entry outside ASCII.
  let goUnicode = 'clean';
  if (queries.some((q) => q.includes('\ufffd'))) goUnicode = 'handback';
  else
    for (const t of texts) {
      if (nonASCII(t) && cfg.allowNonASCII) {
        goUnicode = 'handback';
        break;
      }
      if (profane(t)) {
        goUnicode = 'profane';
        break;
      }
    }
  return { name, rows: cfg.rows, queries, node, go, goUnicode };
}
const checks = [
  check('ideographic space only: no text', 'shipped', ['\u3000']),
  check('NBSP, line and paragraph separators, BOM: no text', 'shipped', [
    '\u00a0\u2028\u2029\ufeff\u205f',
  ]),
  check('NEL is not JavaScript whitespace: text, clean', 'shipped', ['\u0085']),
  check('zero-width space is not whitespace: text, clean', 'shipped', ['\u200b']),
  check('Mongolian vowel separator is not whitespace: text, clean', 'shipped', ['\u180e']),
  check('accented clean word', 'shipped', ['café']),
  check('accented clean word, emptied allow row', 'emptyAllow', ['naïve']),
  check('full-width profane word', 'shipped', ['ｐｏｒｎ']),
  check('confusable inside Unicode spaces', 'shipped', ['\u3000pörn\u3000']),
  check('mathematical bold letters (surrogate pairs)', 'shipped', ['𝐩𝐨𝐫𝐧']),
  check('circled letters', 'shipped', ['ⓟⓞⓡⓝ']),
  check('an emoji inside a word (a wildcard is one UTF-16 unit)', 'shipped', ['f😀ck']),
  check('a middle dot inside a word', 'shipped', ['f·ck']),
  check('an emoji next to a clean word', 'shipped', ['🐱 cat']),
  check('full-width allow word', 'shipped', ['ｃｌａｓｓ']),
  check('ASCII allow word with a Cyrillic letter', 'shipped', ['clаss']),
  check('Turkish dotted capital I', 'shipped', ['İSTANBUL']),
  check('Turkish dotless i', 'shipped', ['ıstanbul']),
  check('Greek capitals with a final sigma', 'shipped', ['ΣΙΣΥΦΟΣ']),
  check('Kelvin sign in a clean word', 'shipped', ['\u212aitten']),
  check('combining mark inside a profane word', 'shipped', ['po\u0301rn']),
  check('combining mark after a profane word', 'shipped', ['porn\u0301']),
  check('mixed scripts around a profane word', 'shipped', ['猫 ass です']),
  check('mixed scripts, clean', 'shipped', ['猫 cat です']),
  check('profane in the second query of two', 'shipped', ['café', 'ｐｏｒｎ']),
  check('a space-only query, then a clean one', 'shipped', ['\u3000', 'cat']),
  check('managed list, full-width profane word', 'managedShipped', ['ｐｏｒｎ']),
  check('managed list, accented clean word', 'managedShipped', ['crème brûlée']),
  check('emptied allow row, full-width allow word', 'emptyAllow', ['ｃｌａｓｓ']),
  check('U+FFFD inside a word: handed back', 'shipped', ['p\ufffdrn']),
  check('U+FFFD alone: handed back', 'shipped', ['\ufffd']),
  check('allow row outside ASCII, non-ASCII text: handed back', 'unicodeAllow', ['café']),
  check('allow row outside ASCII, ASCII text: answered', 'unicodeAllow', ['cat']),
  check('allow row outside ASCII, profane ASCII first: answered', 'unicodeAllow', ['ass', 'café']),
];
for (const v of ['clean', 'profane'])
  if (checks.filter((c) => c.node === v).length < 5) throw new Error(`too few ${v} checks`);

const outDir = join(HERE, 'profanity-unicode');
mkdirSync(outDir, { recursive: true });
writeFileSync(
  join(outDir, 'cases.json'),
  JSON.stringify({
    node: process.version,
    obscenity: obscenityVersion,
    checks,
    corpus: { inputs, verdicts },
  }) + '\n'
);
const profaneCount = (s) => [...s].filter((c) => c === '1').length;
console.log(
  `unicode.json: blacklist ${tables.blacklist.length}, whitelist ${tables.whitelist.length}, space ${space.length}, lowerAscii ${lowerAscii.length} (node ${process.version}, unicode ${process.versions.unicode}); ` +
    `cases.json: ${checks.length} checks, ${inputs.length} corpus inputs, profane ${Object.entries(
      verdicts
    )
      .map(([n, v]) => `${n} ${profaneCount(v)}`)
      .join(', ')}`
);
