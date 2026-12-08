/** Tensor names a network has; an array entry needs any one of its names. */
type KeyRule = readonly (string | readonly string[])[];
type Shapes = Map<string, number[]>;
/** How many times larger than its input the network's output is. */
type ScaleRule = (shapes: Shapes) => number | undefined;

const dimension = (shapes: Shapes, name: string, axis: number) => shapes.get(name)?.[axis];
const isqrt = (value: number) => Math.floor(Math.sqrt(value));

/** One past the highest N among the tensors named `prefix.N.…`. */
function sequenceLength(shapes: Shapes, prefix: string) {
  let length = 0;
  for (const name of shapes.keys())
    if (name.startsWith(`${prefix}.`))
      length = Math.max(length, Number(name.slice(prefix.length + 1).split('.')[0]) + 1);
  return length;
}

/** Stages of a convolution and a PixelShuffle, named `upsample.0`, `upsample.2` and so on. */
function pixelShuffleScale(shapes: Shapes) {
  let scale = 1;
  for (let stage = 0; stage < 10; stage += 2) {
    const shape = shapes.get(`upsample.${stage}.weight`);
    if (!shape) break;
    scale *= isqrt(Math.floor(shape[0] / shape[1]));
  }
  return scale;
}

/** A layer feeding one PixelShuffle holds the output's channels times the scale squared. */
function shuffledChannelsScale(channels?: number, inputChannels?: number) {
  if (!channels || !inputChannels) return undefined;
  const outputChannels = [inputChannels, 3, 4, 1].find(
    (candidate) => channels % candidate === 0 && Number.isInteger(Math.sqrt(channels / candidate))
  );
  return outputChannels && Math.sqrt(channels / outputChannels);
}

/** An ESRGAN doubles once per upsampling convolution, after shrinking an input it unshuffles. */
function esrganScale(doublings: number, inputChannels?: number, outputChannels?: number) {
  if (!inputChannels || !outputChannels) return undefined;
  const unshuffle =
    inputChannels === outputChannels * 4 ? 2 : inputChannels === outputChannels * 16 ? 4 : 1;
  return Math.floor(2 ** doublings / unshuffle);
}

const esrganScaleInOriginalNaming: ScaleRule = (shapes) => {
  const layers = sequenceLength(shapes, 'model');
  return esrganScale(
    Math.floor((layers - 5) / 3),
    dimension(shapes, 'model.0.weight', 1),
    dimension(shapes, `model.${layers - 1}.weight`, 0)
  );
};

const esrganScaleInBasicSrNaming: ScaleRule = (shapes) => {
  let doublings = 0;
  for (const name of shapes.keys())
    doublings = Math.max(
      doublings,
      Number(/^(?:upconv|conv_up)(\d)\.weight$/.exec(name)?.[1] ?? 0)
    );
  return esrganScale(
    doublings,
    dimension(shapes, 'conv_first.weight', 1),
    dimension(shapes, 'conv_last.weight', 0)
  );
};

const swinIrScale: ScaleRule = (shapes) => {
  // A network over an unshuffled input names this layer `conv_first.1`; its scale is left unread.
  const inputChannels = dimension(shapes, 'conv_first.weight', 1);
  if (!inputChannels) return undefined;

  if (shapes.has('conv_before_upsample.0.weight')) {
    if (!shapes.has('conv_up1.weight')) return pixelShuffleScale(shapes);
    const doublings = [...shapes.keys()].filter(
      (name) => name.includes('conv_up') && !name.includes('bias')
    );
    return 2 ** doublings.length;
  }
  if (!shapes.has('upsample.0.weight')) return 1;
  const outputChannels = dimension(shapes, 'conv_last.weight', 0) ?? inputChannels;
  return isqrt(Math.floor((dimension(shapes, 'upsample.0.bias', 0) ?? 0) / outputChannels));
};

const swin2SrScale: ScaleRule = (shapes) => {
  if (shapes.has('conv_hr.weight') && !shapes.has('conv_bicubic.weight')) return 4;
  if (
    ['conv_bicubic.weight', 'conv_after_body_hf.weight', 'conv_before_upsample.0.weight'].some(
      (name) => shapes.has(name)
    )
  )
    return pixelShuffleScale(shapes);

  const direct = dimension(shapes, 'upsample.0.weight', 0);
  const inputChannels = dimension(shapes, 'conv_first.weight', 1);
  return direct && inputChannels ? isqrt(Math.floor(direct / inputChannels)) : 1;
};

const datScale: ScaleRule = (shapes) => {
  if (shapes.has('conv_last.weight')) return pixelShuffleScale(shapes);
  const direct = dimension(shapes, 'upsample.0.weight', 0);
  const inputChannels = dimension(shapes, 'conv_first.weight', 1);
  return direct && inputChannels ? isqrt(Math.floor(direct / inputChannels)) : undefined;
};

const mmRealSrScale: ScaleRule = (shapes) => {
  const inputChannels = dimension(shapes, 'conv_first.weight', 1);
  const outputChannels = dimension(shapes, 'conv_last.weight', 0);
  if (!inputChannels || !outputChannels) return undefined;
  return { 1: 4, 4: 2, 16: 1 }[inputChannels / outputChannels];
};

// Key checks and scales follow spandrel (ComfyUI's upscale model loader), in its order, so a file
// is described as the loader builds it. Change a rule only against spandrel's registry.
const UPSCALER_NETWORKS = [
  [
    'Compact',
    ['body.0.weight', 'body.1.weight'],
    (shapes) =>
      shuffledChannelsScale(
        dimension(shapes, `body.${sequenceLength(shapes, 'body') - 1}.bias`, 0),
        dimension(shapes, 'body.0.weight', 1)
      ),
  ],
  [
    'HAT',
    [
      'relative_position_index_SA',
      'layers.0.residual_group.blocks.0.conv_block.cab.0.weight',
      'layers.0.residual_group.overlap_attn.qkv.weight',
    ],
    pixelShuffleScale,
  ],
  [
    'Swin2SR',
    [
      'layers.0.residual_group.blocks.0.attn.relative_position_index',
      'layers.0.residual_group.blocks.0.mlp.fc1.bias',
      'patch_embed.proj.weight',
      'conv_first.weight',
    ],
    swin2SrScale,
  ],
  [
    'SwinIR',
    [
      'layers.0.residual_group.blocks.0.attn.relative_position_index',
      'layers.0.residual_group.blocks.0.mlp.fc1.bias',
      ['conv_first.weight', 'conv_first.1.weight'],
    ],
    swinIrScale,
  ],
  [
    'DAT',
    [
      'before_RG.1.weight',
      'layers.0.blocks.0.attn.attns.0.rpe_biases',
      'layers.0.blocks.0.attn.channel_interaction.1.weight',
    ],
    datScale,
  ],
  // Shares ESRGAN's layers, so it has to be claimed before the ESRGAN rules.
  [
    'MMRealSR',
    [
      'conv_first.weight',
      'body.0.rdb1.conv1.weight',
      'de_net.conv_first.0.weight',
      'dd_embed.0.weight',
    ],
    mmRealSrScale,
  ],
  [
    'SPAN',
    ['conv_1.sk.weight', 'block_1.c1_r.sk.weight', 'conv_cat.weight', 'upsampler.0.weight'],
    (shapes) =>
      shuffledChannelsScale(
        dimension(shapes, 'upsampler.0.weight', 0),
        dimension(shapes, 'conv_1.sk.weight', 1)
      ),
  ],
  [
    'ESRGAN',
    ['model.0.weight', ['model.1.sub.0.RDB1.conv1.0.weight', 'model.1.sub.0.RDB1.conv1x1.weight']],
    esrganScaleInOriginalNaming,
  ],
  [
    'ESRGAN',
    ['conv_first.weight', 'body.0.rdb1.conv1.weight', 'conv_body.weight', 'conv_last.weight'],
    esrganScaleInBasicSrNaming,
  ],
  [
    'ESRGAN',
    [
      'conv_first.weight',
      'RRDB_trunk.0.RDB1.conv1.weight',
      'trunk_conv.weight',
      'conv_last.weight',
    ],
    esrganScaleInBasicSrNaming,
  ],
  [
    'PLKSR',
    [
      'feats.0.weight',
      'feats.1.refine.weight',
      ['feats.1.lk.conv.weight', 'feats.1.lk.convs.0.weight', 'feats.1.lk.mn_conv.weight'],
      ['feats.1.channe_mixer.0.weight', 'feats.1.channel_mixer.0.weight'],
    ],
    (shapes) => {
      const channels = dimension(shapes, `feats.${sequenceLength(shapes, 'feats') - 1}.weight`, 0);
      return channels ? isqrt(Math.floor(channels / 3)) : undefined;
    },
  ],
] as const satisfies readonly (readonly [architecture: string, keys: KeyRule, scale: ScaleRule])[];

export type UpscalerArchitecture = (typeof UPSCALER_NETWORKS)[number][0];

// A prefix every name carries when the network was saved inside a wrapper; spandrel strips these.
const WRAPPER_PREFIXES = ['module.', 'netG.'];

export type UpscalerNetwork = { architecture: UpscalerArchitecture; scale?: number };

/** The upscaler network these tensors form, or null when it is none of the above. */
export function describeUpscaler(
  tensors: { name: string; shape: number[] }[]
): UpscalerNetwork | null {
  let names = tensors.map(({ name }) => name);
  for (const prefix of WRAPPER_PREFIXES)
    if (names.length && names.every((name) => name.startsWith(prefix)))
      names = names.map((name) => name.slice(prefix.length));

  const shapes: Shapes = new Map(tensors.map(({ shape }, index) => [names[index], shape]));
  const has = (key: KeyRule[number]) =>
    typeof key === 'string' ? shapes.has(key) : key.some((name) => shapes.has(name));
  const network = UPSCALER_NETWORKS.find(([, keys]) => keys.every(has));
  if (!network) return null;

  const [architecture, , scaleOf] = network;
  const scale = scaleOf(shapes);
  return scale ? { architecture, scale } : { architecture };
}
