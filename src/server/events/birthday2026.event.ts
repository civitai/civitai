import type { REDIS_KEYS } from '~/server/redis/client';
import {
  BIRTHDAY_2026_ENDS_AT,
  BIRTHDAY_2026_EVENT,
  BIRTHDAY_2026_PREVIEW_FROM,
  BIRTHDAY_2026_STARTS_AT,
  BIRTHDAY_2026_TEAMS,
} from '~/shared/constants/birthday2026.constants';
import { EVENT_DECORATION_DEFINITIONS } from '~/shared/constants/event-decoration.constants';
import { createEvent } from './base.event';

// The event name is the redis key, the PRNG seed for team assignment, the cosmetics' data.event and
// the page slug. Typed against the REDIS_KEYS entry so the two strings cannot drift apart.
const name: (typeof REDIS_KEYS)['BIRTHDAY']['2026']['BASE'] = BIRTHDAY_2026_EVENT;

// The page states the wait the placement service enforces, read from the same definition.
const moveCooldownMin =
  (EVENT_DECORATION_DEFINITIONS.find((d) => d.event === BIRTHDAY_2026_EVENT)?.moveCooldownMs ?? 0) /
  60_000;

export const birthday2026 = createEvent(name, {
  title: "Civitai's 4th Birthday",
  page: {
    headline: 'Civitai turns 4.',
    headlineAccent: 'Pick up a hat.',
    heroImage: '4a5e404d-ece2-4cca-bbab-cb5a7b0d8d9d',
    homeImage: '15d5d13d-42ad-4d93-9bbe-a50179a5240e',
    // The 42-second cut. Its duration is the file's own (mvhd 42411 / 1000); re-read it on a new cut.
    heroVideo: { id: 'ecd5aeef-b4d5-497d-bdd7-51750c302122', title: 'Hats On', duration: 42.411 },
    dates: 'Nov 1 to Nov 30',
    survey: {
      text: 'Tell us how Team Hats went and earn a badge.',
      cta: 'Take the survey',
      href: 'https://survey.civitai.com/s/team-hats-2026',
    },
    summary:
      'Four color teams. Put party hats on your images, models and articles. Views, reactions, comments, stickers, accepted remixes and stories, and model likes from signed-in members all score for your team.',
    steps: [
      {
        title: 'Join',
        body: 'You land on one of four teams at random and get a free Party Cap in your color. Your team is yours for the whole event.',
      },
      {
        title: 'Hat your best work',
        body: `Each hat sits on one of your own posts at a time, alongside any frame. Move it any time, with a ${moveCooldownMin}-minute wait between moves.`,
      },
      {
        title: 'Score for your team',
        body: "While your content wears a hat, its views, reactions, comments, stickers, accepted remixes and stories, and model likes from signed-in members count for your team. Hats keep earning while you're away, so there's nothing to do daily.",
      },
    ],
    prize: {
      title: 'Birthday 2026 Champion badge',
      body: 'An animated badge in the winning color, for every member of the winning team whose hats earned points.',
    },
    prizeBadge: {
      Yellow: {
        animated: '3304b431-f9c2-4d9c-beac-6ca6671ce172',
        static: 'c447b59d-bc02-4e7f-a83b-ad1efe3a70cf',
      },
      Blue: {
        animated: '02e9c821-e76d-403f-85bf-5c1ed81d6c12',
        static: 'aa5ee01e-dfee-458a-9431-16c5e8656754',
      },
      Pink: {
        animated: '7b8240c0-eb61-4aff-8eeb-ea25ac6f1070',
        static: '271a8ed5-46ae-47bc-8e63-7f913859bd3b',
      },
      Green: {
        animated: 'b9049441-eff3-4765-95ac-a121a2475f83',
        static: '0c6d2d0a-ab63-45ee-925f-4019ee78db20',
      },
    },
    faq: [
      {
        question: 'What happens to my hats when the event ends?',
        answer:
          "You keep them. They stay on your content and you can still move them, they just stop scoring and aren't sold any more.",
      },
      {
        question: 'Do I keep hats bought during the tester and mod preview?',
        answer: 'Yes.',
      },
      {
        question: 'Do I need to do anything every day?',
        answer:
          "No. A hat keeps earning while it's on your content, whether or not you visit. Place it once and it scores for your team while you're away.",
      },
      {
        question: 'Can I change teams?',
        answer: 'No. Teams are assigned at random when you join and stay fixed.',
      },
      {
        question: "Won't the biggest creators make it unfair?",
        answer:
          "We've thought about that. Teams are still random, but we make sure the most active creators are spread evenly across all four teams, so no team starts out stacked.",
      },
    ],
  },
  banner: {
    accent: 'Pick up a hat.',
    text: 'Four color teams, Nov 1 to Nov 30. Hat your best work and score for your team.',
    cta: 'Join a team',
    joinedCta: 'See the standings',
    // The hero art's backdrop, so the strip runs on seamlessly to the left of the image.
    background: '#1c1a30',
  },
  promo: {
    postEditor: {
      body: 'Put a party hat on an image in this post. Its views and reactions score for your team.',
      draftNote: 'Scores once people can see it.',
    },
    articleEditor: {
      body: 'Put a party hat on this article. Its views, reactions and comments score for your team.',
      draftNote: 'Scores once it is published.',
    },
    modelEditor: {
      body: 'Put a party hat on this model. Its views and likes score for your team.',
      draftNote: 'Scores once it is published.',
    },
    homeBlock: {
      eyebrow: "Civitai's 4th Birthday",
      cta: 'See the event',
    },
  },
  // Copies: consumers must never be able to mutate the shared constants.
  startDate: new Date(BIRTHDAY_2026_STARTS_AT.getTime()),
  endDate: new Date(BIRTHDAY_2026_ENDS_AT.getTime()),
  // Behind the flag; flagged users play from previewFrom. See event-access.ts.
  featureFlag: 'birthday2026',
  previewFrom: new Date(BIRTHDAY_2026_PREVIEW_FROM.getTime()),
  teams: BIRTHDAY_2026_TEAMS,
  // Display name only; the join cosmetic is found by data (event, team, design).
  cosmeticName: 'Party Cap',
  join: { claimKey: 'claimed', design: 'basic', balance: true },
  badgePrefix: 'Birthday 2026',
  scoring: {
    capPerActorPerOwnerPerDay: 50,
    storySparksPerActorPerDay: 3,
    teamRemixWaiver: { perPlacerPerDay: 10 },
    types: {
      view: { weight: 1, once: 'day', entities: ['Image', 'Model', 'Article'] },
      reaction: { weight: 5, once: 'event', entities: ['Image', 'Article'] },
      comment: { weight: 5, once: 'event', entities: ['Image', 'Article'] },
      sticker: { weight: 10, once: 'event', entities: ['Image'] },
      remix: { weight: 25, once: 'event', entities: ['Image'] },
      modelLike: { weight: 5, once: 'event', entities: ['Model'] },
    },
    newAccountDays: 7,
    finalizeAfterMs: 24 * 60 * 60 * 1000,
    // The music-video Crucibles: 1M each, 500k / 300k / 200k to the teams of its 1st / 2nd / 3rd
    // entrants, dated to its end. Every placement counts, so one entrant can earn twice; a staff
    // entry wins nothing, and a placer with no team leaves that share unawarded.
    teamAwards: [
      {
        team: 'Green',
        points: 500_000,
        at: new Date('2026-11-06T11:15:06.595Z'),
        reason: 'Crucible 254 Stomp-Clap, 1st',
      },
      {
        team: 'Blue',
        points: 300_000,
        at: new Date('2026-11-06T11:15:06.595Z'),
        reason: 'Crucible 254 Stomp-Clap, 2nd',
      },
      {
        team: 'Blue',
        points: 200_000,
        at: new Date('2026-11-06T11:15:06.595Z'),
        reason: 'Crucible 254 Stomp-Clap, 3rd',
      },
      {
        team: 'Yellow',
        points: 500_000,
        at: new Date('2026-11-06T11:15:07.088Z'),
        reason: 'Crucible 255 J-pop, 1st',
      },
      {
        team: 'Blue',
        points: 300_000,
        at: new Date('2026-11-06T11:15:07.088Z'),
        reason: 'Crucible 255 J-pop, 2nd',
      },
      {
        team: 'Yellow',
        points: 200_000,
        at: new Date('2026-11-06T11:15:07.088Z'),
        reason: 'Crucible 255 J-pop, 3rd',
      },
      {
        team: 'Pink',
        points: 500_000,
        at: new Date('2026-11-06T11:15:07.565Z'),
        reason: 'Crucible 256 Disco Funk, 1st',
      },
      {
        team: 'Yellow',
        points: 300_000,
        at: new Date('2026-11-06T11:15:07.565Z'),
        reason: 'Crucible 256 Disco Funk, 2nd',
      },
      {
        team: 'Blue',
        points: 200_000,
        at: new Date('2026-11-06T11:15:07.565Z'),
        reason: 'Crucible 256 Disco Funk, 3rd',
      },
    ],
  },
  turf: {
    mode: 'shadow',
    testerFlag: 'birthday2026-turf',
    // Launch values only. Later steps are set through the live override (turf/config.ts) and are
    // not announced ahead of time.
    supply: [{ from: new Date('2026-11-01T00:00:00Z'), perHour: 5, cap: 50 }],
    creditedPlayers: [{ from: new Date('2026-11-01T00:00:00Z'), players: 25 }],
    renderLimit: 12,
    mapMaxEntries: 50_000,
  },
});
