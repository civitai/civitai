import type { ImageGenStepTemplate } from '@civitai/orchestration-client';
import type { SkyBand } from '~/shared/utils/north-pole-time';

/**
 * How a Tree Farm tree is generated: MiniMax H3 (Justin's pick from the tree style trials), with the
 * sky drawn for the North Pole time band the tree will be staged in. Every tree draws each variable
 * afresh: a fixed prompt with only a new seed gives near-identical trees.
 */
export type TreeRecipe = {
  key: string;
  version: number;
  width: number;
  height: number;
  buildStep: (random: () => number, band: SkyBand) => ImageGenStepTemplate;
};

const TEMPLATE =
  'One bare, undecorated Christmas tree: a {shape} with {foliage}, {snow}, {base}, {topper}. Front view, centered, the entire tree in frame from the very tip to the base, with clear empty margin above, below and on both sides. The tree has no ornaments, no baubles, no garland, no tinsel, no ribbons, no string lights. Full, layered evergreen boughs with open, evenly spread areas of green where ornaments can be hung later. Simple uncluttered background: {bg}. Style: {style}. No text, no letters, no logos, no characters, no animals, no people, no presents. The illustration fills the whole canvas edge to edge, with no border, frame or white margin around the picture.';

const STYLE =
  'Bright cartoon illustration with thick bold black outlines, flat cel shading with simple highlights, saturated cheerful colors, like a polished mobile game asset';

const VARIABLES = {
  shape: [
    'classic cone-shaped fir',
    'short plump rounded fir',
    'tall slender spruce',
    'wide bushy pine with clearly layered tiers',
    'slightly crooked whimsical fir with a bent tip',
    'chubby squat little fir, almost as wide as it is tall',
  ],
  foliage: [
    'deep forest-green needles',
    'blue-green spruce needles',
    'frosty silver-tipped needles',
    'bright lime-green needles',
    'dark emerald needles with lighter green tips',
  ],
  snow: [
    'no snow on the branches',
    'a light dusting of snow on the branch tips',
    'thick snow piled on the boughs',
    'glittering frost on every bough',
  ],
  base: [
    'standing in a terracotta pot',
    'in a wooden crate planter',
    'planted in a small snowy mound',
    'on a simple red tree stand',
    'in a woven basket',
    'in a painted blue ceramic pot',
    'in a galvanized metal bucket',
    'on a little round log stump',
  ],
  topper: ['with a plain gold star on top', 'with a bare pointed tip and nothing on top'],
} as const;

const BANDS: Record<
  SkyBand,
  { background: string; shade: readonly string[]; sky: readonly string[] }
> = {
  dawn: {
    background:
      'a soft {shade} winter dawn sky with {sky}, gentle snowy hills and a few small snow-covered pine trees far behind',
    shade: [
      'peach-pink fading to pale blue',
      'lavender-rose',
      'apricot and periwinkle',
      'soft coral and powder blue',
    ],
    sky: [
      'the first golden light glowing on the horizon and a few fading stars',
      'pink-tinged wispy clouds and soft drifting snowflakes',
      'a low pale sun just peeking over the hills',
      'a faint pastel glow and gently falling snow',
    ],
  },
  day: {
    background:
      'a {shade} winter daytime sky with {sky}, gentle snowy hills and a few small snow-covered pine trees far behind',
    shade: ['bright clear sky-blue', 'crisp cerulean', 'pale icy blue', 'cheerful cornflower blue'],
    sky: [
      'soft round falling snowflakes',
      'a few puffy white clouds',
      'bright winter sunshine and sparkling snow',
      'light flurries drifting down',
    ],
  },
  dusk: {
    background:
      'a {shade} winter dusk sky with {sky}, gentle snowy hills and a few small snow-covered pine trees far behind',
    shade: [
      'warm orange fading to violet',
      'rose-gold fading to indigo',
      'magenta and twilight blue',
      'amber and deep purple',
    ],
    sky: [
      'the first bright evening star',
      'a thin crescent moon rising',
      'soft snowfall in the last light',
      'a glowing band of sunset along the hills',
    ],
  },
  night: {
    background:
      'a {shade} night sky with {sky}, gentle moonlit snowy hills and a few small snow-covered pine trees far behind',
    shade: [
      'deep midnight navy',
      'dark indigo-blue',
      'rich royal night-blue',
      'icy cobalt night-blue',
      'deep sapphire blue',
    ],
    sky: [
      'twinkling stars and soft falling snowflakes',
      'a glowing crescent moon and scattered stars',
      'gentle snowfall and a few faint stars',
      'a round pale moon low in the sky and soft snowflakes',
      'a dusting of tiny stars and a faint icy-blue glow along the horizon',
    ],
  },
};

const pick = <T>(list: readonly T[], random: () => number) =>
  list[Math.floor(random() * list.length)];

function fillPrompt(random: () => number, band: SkyBand) {
  const sky = BANDS[band];
  const values: Record<string, string> = {
    shape: pick(VARIABLES.shape, random),
    foliage: pick(VARIABLES.foliage, random),
    snow: pick(VARIABLES.snow, random),
    base: pick(VARIABLES.base, random),
    topper: pick(VARIABLES.topper, random),
    style: STYLE,
    bg: sky.background
      .replace('{shade}', pick(sky.shade, random))
      .replace('{sky}', pick(sky.sky, random)),
  };
  return TEMPLATE.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? '');
}

export const ACTIVE_TREE_RECIPE: TreeRecipe = {
  key: 'h3-bands',
  version: 2,
  width: 1696,
  height: 2560,
  buildStep(random, band) {
    return {
      $type: 'imageGen',
      input: {
        engine: 'comfy',
        ecosystem: 'h3-image',
        operation: 'createImage',
        diffusionModel: 'urn:air:minimaxh3image:diffusionmodel:civitai:3045541@3463368',
        prompt: fillPrompt(random, band),
        width: this.width,
        height: this.height,
        quantity: 1,
        seed: Math.floor(random() * 2_147_483_647),
      },
    } as ImageGenStepTemplate;
  },
};

export const recipeLabel = (recipe: TreeRecipe) => `${recipe.key}@${recipe.version}`;
