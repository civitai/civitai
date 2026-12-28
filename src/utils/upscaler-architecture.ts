/** Tensor names a network has; an array entry needs any one of its names. */
type KeyRule = readonly (string | readonly string[])[];

// Subsets of the key checks of spandrel (ComfyUI's upscale model loader), in its order, so a file
// gets the name the loader gives it. Change a rule only against spandrel's registry.
const UPSCALER_ARCHITECTURES = [
  ['Compact', ['body.0.weight', 'body.1.weight']],
  [
    'HAT',
    [
      'relative_position_index_SA',
      'layers.0.residual_group.blocks.0.conv_block.cab.0.weight',
      'layers.0.residual_group.overlap_attn.qkv.weight',
    ],
  ],
  [
    'Swin2SR',
    [
      'layers.0.residual_group.blocks.0.attn.relative_position_index',
      'layers.0.residual_group.blocks.0.mlp.fc1.bias',
      'patch_embed.proj.weight',
      'conv_first.weight',
    ],
  ],
  [
    'SwinIR',
    [
      'layers.0.residual_group.blocks.0.attn.relative_position_index',
      'layers.0.residual_group.blocks.0.mlp.fc1.bias',
      ['conv_first.weight', 'conv_first.1.weight'],
    ],
  ],
  [
    'DAT',
    [
      'before_RG.1.weight',
      'layers.0.blocks.0.attn.attns.0.rpe_biases',
      'layers.0.blocks.0.attn.channel_interaction.1.weight',
    ],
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
  ],
  ['SPAN', ['conv_1.sk.weight', 'block_1.c1_r.sk.weight', 'conv_cat.weight', 'upsampler.0.weight']],
  [
    'ESRGAN',
    ['model.0.weight', ['model.1.sub.0.RDB1.conv1.0.weight', 'model.1.sub.0.RDB1.conv1x1.weight']],
  ],
  [
    'ESRGAN',
    ['conv_first.weight', 'body.0.rdb1.conv1.weight', 'conv_body.weight', 'conv_last.weight'],
  ],
  [
    'ESRGAN',
    [
      'conv_first.weight',
      'RRDB_trunk.0.RDB1.conv1.weight',
      'trunk_conv.weight',
      'conv_last.weight',
    ],
  ],
  [
    'PLKSR',
    [
      'feats.0.weight',
      'feats.1.refine.weight',
      ['feats.1.lk.conv.weight', 'feats.1.lk.convs.0.weight', 'feats.1.lk.mn_conv.weight'],
      ['feats.1.channe_mixer.0.weight', 'feats.1.channel_mixer.0.weight'],
    ],
  ],
] as const satisfies readonly (readonly [architecture: string, keys: KeyRule])[];

export type UpscalerArchitecture = (typeof UPSCALER_ARCHITECTURES)[number][0];

// A prefix every name carries when the network was saved inside a wrapper; spandrel strips these.
const WRAPPER_PREFIXES = ['module.', 'netG.'];

/** The upscaler network these tensor names describe, or null when it is none of the above. */
export function detectUpscalerArchitecture(tensorNames: string[]): UpscalerArchitecture | null {
  let names = tensorNames;
  for (const prefix of WRAPPER_PREFIXES)
    if (names.length && names.every((name) => name.startsWith(prefix)))
      names = names.map((name) => name.slice(prefix.length));

  const present = new Set(names);
  const has = (key: KeyRule[number]) =>
    typeof key === 'string' ? present.has(key) : key.some((name) => present.has(name));
  return UPSCALER_ARCHITECTURES.find(([, keys]) => keys.every(has))?.[0] ?? null;
}
