import { MIN_MANAGED_PROFANITY_ENTRIES } from '@civitai/mod-utils/profanity/word-rules';
// FIXED order — this is the tab order, not an alphabetical sort; changing it moves tabs under
// people. (Blocklist.type is a plain string column — no shared DB enum to import.)
export const BLOCKLIST_TYPES = [
  'EmailDomain',
  'EmailDomainSuffix',
  'LinkDomain',
  'MessagePattern',
  'UsernameExact',
  'UsernamePartial',
  'PromptBenignPhrase',
  'NegativeBenignPhrase',
  'ProfanityBenignWord',
  'AppProtectedBrandTerm',
  'SemanticSearchPoiRefuse',
  'SemanticSearchMinorSafe',
  'ProfanityWord',
  'ScanMinorReviewTag',
] as const;

/** The semantic search query rule types, read by the main app's query audit. */
export const QUERY_RULE_TYPES: readonly BlocklistType[] = [
  'SemanticSearchPoiRefuse',
  'SemanticSearchMinorSafe',
];

export type BlocklistType = (typeof BLOCKLIST_TYPES)[number];

export const humanizeBlocklistType = (t: string) => t.replace(/([a-z])([A-Z])/g, '$1 $2');

// Shared by both phrase lists — the same caveat in two literals drifts. Not on the profanity
// list, which matches whole words and so has no gap.
const PHRASE_GAP_RULE =
  ' A phrase only counts as whitelisted when its words are separated by spacing or punctuation.' +
  ' If anything else sits between them, the phrase is treated as not whitelisted for that' +
  ' occurrence, deliberately, so text cannot be hidden inside a whitelisted phrase. When that' +
  ' happens the flag you see may name the phrase itself.';

export const BLOCKLIST_DESCRIPTIONS: Partial<Record<BlocklistType, string>> = {
  ScanMinorReviewTag:
    'Image tag names the scan reads when routing images rated below R to the minor review queue.' +
    " Change only on the Moderation Lead's instruction. An empty list keeps the earlier routing." +
    ' Changes apply within a few minutes.',
  EmailDomain:
    'Disposable-email domains blocked at signup. 🔴 A weekly job re-syncs this list from the' +
    ' upstream disposable-email-domains project, and it re-adds anything it still carries. So' +
    ' removing a domain that is on the upstream list holds until the next Sunday run and then' +
    ' silently comes back. Removing one the upstream list does not carry is permanent.',
  EmailDomainSuffix:
    'Blocks a domain AND every subdomain of it at signup — one entry of "evil.example" refuses' +
    ' anything@a.evil.example as well as anything@evil.example. Use it for a domain whose owner' +
    ' mints fresh subdomains per account; the plain Email Domain list matches the exact domain' +
    ' only, which such a farm never trips twice.' +
    ' 🔴 Check what else lives under the domain before adding it. Blocking a shared host takes' +
    ' every one of its users with it. Filter the Email Domain tab for the domain first — shared' +
    ' hosts like "dynv6.net" carry many separate entries there, and "co.uk" and "org.uk" are on' +
    ' that list too.' +
    ' Entries here are yours: nothing syncs this list, so what you add stays and what you remove' +
    ' stays removed. An entry refuses NEW signups on the domain. It does not touch accounts that' +
    ' already have an address there and cannot lock anyone out of signing in. Single-label entries' +
    ' ("com") are ignored, so a typo cannot take out a whole TLD.',
  MessagePattern:
    'Case-insensitive substrings matched against chat messages and comments. A chat message that' +
    ' contains one is REFUSED; a comment is accepted and reported instead — it lands in the report' +
    ' queue as an automated report naming the pattern, and the author is told nothing, so a spam run' +
    ' cannot use the error to find out which words to change.',
  PromptBenignPhrase:
    'Whole phrases in the positive prompt that innocently contain a minor/POI detection word (proper nouns, technical terms). Each phrase is blanked from the prompt before the scan audit runs, so it never false-flags an image for review. Enter the full phrase — e.g. "teen titans", "minor barrel distortion".' +
    PHRASE_GAP_RULE,
  NegativeBenignPhrase:
    'Same as Prompt Benign Phrase, but matched against the negative prompt — e.g. "mature content". Use for boilerplate negatives that trip the minor audit.' +
    PHRASE_GAP_RULE,
  ProfanityBenignWord:
    'Single words that innocently contain a profanity token — "spreadsheet" contains "spread", "cockpit" contains "cock". The whole word is exempted from the profanity filter. One word per entry — an entry with a space or punctuation in it can never match, so it is refused. This list REPLACES the one shipped with the site (it was seeded from it), so removing an entry here really does remove it. Applies wherever the managed profanity list does; the re-audit of recorded generation prompts keeps the shipped list.' +
    ' A few tokens are also exempt in code regardless of this list, because' +
    " obscenity's own patterns match them more broadly than the word they stand for (see LIBRARY_OVERMATCH_TOKENS)." +
    ' That exemption covers flagging, not the censoring of already-published text, and cannot be changed from here.',
  SemanticSearchPoiRefuse:
    'Names of real people a semantic search query must not ask for, ON TOP of the list built into' +
    ' the site (which stays as it is: add only names it misses). A query that names one is refused' +
    ' for everyone but moderators. Matched as whole words, case-insensitive. Use the dry run below to' +
    ' check a query before and after an edit; changes apply within a few minutes.',
  SemanticSearchMinorSafe:
    'Words that make a semantic search query read as being about minors, ON TOP of the list built' +
    ' into the site (add only words it misses). A query containing one is narrowed to safe results' +
    ' for everyone but moderators, and refused for moderators. Matched as whole words, plurals' +
    ' included, case-insensitive. Use the dry run below to check a query; changes apply within a few' +
    ' minutes.',
  ProfanityWord:
    'Words the profanity filter flags on civitai.com: masked in comments, reviews and chat, refused in search, and checked by model and bounty auto-NSFW and app shared-data moderation. The generation gate does not use it; the orchestrator rates prompts. This list REPLACES the one shipped with the site (it was seeded from it), so removing an entry really removes it.' +
    " It is the only source: the filter library's own built-in English words do not apply alongside it, so a word missing here is not blocked." +
    ` It must keep at least ${MIN_MANAGED_PROFANITY_ENTRIES} usable entries: a removal below that is refused, and a list below it is ignored in favour of the shipped one.` +
    ' Matching is inside words too, so a short entry can mask parts of many ordinary words: an entry needs at least 4 letters, or 3 with | at its start or end or when it is on the shipped list; wrap it in | (as in |word|) to match it only as a whole word.' +
    ' Entries are publicly readable, like the shipped list: never add names, handles or other personal details.' +
    ' Server checks pick up a change within a few minutes. A model or bounty an entry marked NSFW stays marked after the entry is removed.',
  AppProtectedBrandTerm:
    'Brand, product and company names that flag an app. The agent review flags a submission whose' +
    ' name or slug contains one (look-alike spellings included) and sends it to the normal review' +
    ' queue for a person to decide. A listing that calls itself unofficial or not affiliated is' +
    " still flagged. The same check badges an approved app's listing edit that changes its name," +
    ' icon or cover. Enter the name as people write it, one per entry. An EMPTY list does not pass' +
    ' submissions: it marks every impersonation check incomplete, so nothing reaches the fast lane' +
    ' until this list has entries.',
};
