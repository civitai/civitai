import type { AdSize, AdSizeLUT } from '~/components/Ads/ad-frame';
import { adUnitFactory } from '~/components/Ads/AdUnitFactory';

// Sizes per placement, shared by the direct (.red) units below and the Sparteo placements (.com).
export const FEED_SIZES: AdSize[] = [
  [320, 100],
  [320, 50],
  [300, 250],
  [300, 100],
  [300, 50],
];

/** max dimensions: 300x600 */
export const SIDE_TALL_SIZES: AdSizeLUT[] = [
  [
    [1200],
    [
      [300, 600],
      [300, 250],
      [336, 280],
    ],
  ],
];

/** max dimensions: 336x280  */
export const SIDE_SIZES: AdSizeLUT[] = [
  [
    [1200],
    [
      [200, 200],
      [250, 250],
      [300, 250],
      [336, 280],
    ],
  ],
];

export const BANNER_SIZES: AdSizeLUT[] = [
  [
    [0, 759],
    [
      [320, 100],
      [320, 50],
      [300, 250],
      [300, 100],
      [300, 50],
      [336, 280],
    ],
  ],
  [
    [760, 1023],
    [
      [468, 60],
      [728, 90],
    ],
  ],
  [
    [1024],
    [
      [728, 90],
      [970, 90],
      [970, 250],
      [980, 90],
    ],
  ],
];

export const STICKY_FOOTER_SIZES: AdSizeLUT[] = [
  [
    [0, 759],
    [
      [320, 50],
      [300, 50],
    ],
  ],
  [[760, 1023], [[728, 90]]],
  [
    [1024],
    [
      [728, 90],
      [970, 90],
      [980, 90],
    ],
  ],
];

export const AdUnitIncontent_1 = adUnitFactory({ adUnit: 'incontent_1', sizes: FEED_SIZES });
export const AdUnitSide_1 = adUnitFactory({ adUnit: 'side_1', lutSizes: SIDE_TALL_SIZES });
export const AdUnitSide_2 = adUnitFactory({ adUnit: 'side_2', lutSizes: SIDE_SIZES });
export const AdUnitTop = adUnitFactory({ adUnit: 'top', lutSizes: BANNER_SIZES });

export const AdUnitAdhesive = adUnitFactory({
  adUnit: 'adhesive',
  lutSizes: [
    [
      [0, 759],
      [
        [1, 1],
        [320, 50],
        [300, 50],
      ],
    ],
    [
      [760, 1023],
      [
        [8, 1],
        [728, 90],
      ],
    ],
    [
      [1024],
      [
        [8, 1],
        [728, 90],
        [970, 90],
        [980, 90],
        [970, 250],
      ],
    ],
  ],
});
