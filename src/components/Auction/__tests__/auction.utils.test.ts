import { describe, expect, it } from 'vitest';
import { canAuction } from '@civitai/shared/basemodel';
import {
  findModelAuction,
  getModelTypesForAuction,
  type AuctionScope,
} from '~/components/Auction/auction.utils';
import { ModelType } from '~/shared/utils/prisma/enums';

// The active add-on auctions' `AuctionBase.addonKey` keys. A rename that orphans one leaves
// that auction taking no bids.
const STORED_KEYS = [
  'Anima',
  'Boogu',
  'Flux1',
  'Illustrious',
  'Krea2',
  'MossImage',
  'NoobAI',
  'Pony',
  'SD1',
  'SDXL',
  'ZImageTurbo',
];

/** An auction by the key its admin page shows: null for featured checkpoints, 'Misc', else its add-on key. */
const scope = (key: string | null): AuctionScope =>
  key === null
    ? { kind: 'checkpoints', addonKey: null }
    : key === 'Misc'
    ? { kind: 'misc', addonKey: null }
    : { kind: 'addons', addonKey: key };
const keyOf = ({ kind, addonKey }: AuctionScope) =>
  kind === 'checkpoints' ? null : kind === 'misc' ? 'Misc' : addonKey;

const auctions = [null, 'Misc', ...STORED_KEYS].map((key) => ({ auctionBase: scope(key) }));
const options = (key: string | null) =>
  getModelTypesForAuction(scope(key) as Parameters<typeof getModelTypesForAuction>[0]);
const lora = (key: string) => options(key).find((o) => o.type === ModelType.LORA)?.baseModels ?? [];

describe('add-on auctions', () => {
  it.each(STORED_KEYS)('%s takes LoRAs and no checkpoints', (key) => {
    expect(lora(key).length).toBeGreaterThan(0);
    expect(options(key).some((o) => o.type === ModelType.Checkpoint)).toBe(false);
  });

  it('a surface auction takes add-ons for every base model on it', () => {
    expect(lora('Flux1')).toEqual(expect.arrayContaining(['Flux.1 D', 'Flux.1 S']));
    expect(lora('Anima')).toEqual(expect.arrayContaining(['Anima', 'Anima Turbo']));
  });

  it('a base model auction takes add-ons for that base model', () => {
    expect(lora('ZImageTurbo')).toContain('ZImageTurbo');
  });

  it('an unknown key takes nothing', () => {
    expect(options('NotAnEcosystem')).toEqual([]);
  });
});

describe('the checkpoint auction', () => {
  it('lists only base models that can be auctioned', () => {
    const [checkpoints, ...rest] = options(null);
    expect(rest).toEqual([]);
    expect(checkpoints.type).toBe(ModelType.Checkpoint);
    expect(checkpoints.baseModels!.length).toBeGreaterThan(0);
    expect(checkpoints.baseModels!.every((key) => canAuction(key))).toBe(true);
  });
});

describe('which auction a model bids into', () => {
  const into = (baseModel: string, isCheckpoint = false) => {
    const auction = findModelAuction(auctions, { baseModel, isCheckpoint });
    return auction ? keyOf(auction.auctionBase) : undefined;
  };

  it('sends a checkpoint to the featured-checkpoints auction', () => {
    expect(into('Flux.1 D', true)).toBeNull();
  });

  it('prefers the auction keyed by the add-on’s own base model', () => {
    expect(into('ZImageTurbo')).toBe('ZImageTurbo');
  });

  it('falls back to its surface’s auction', () => {
    expect(into('Flux.1 D')).toBe('Flux1');
    expect(into('Anima Turbo')).toBe('Anima');
  });

  it('finds none where no auction covers the base model', () => {
    expect(into('ZImageBase')).toBeUndefined();
    expect(into('Not A Base Model')).toBeUndefined();
  });

  // Each bid is checked against the auction it was routed to; a mismatch refuses the bid.
  it.each(['Flux.1 D', 'Anima Turbo', 'ZImageTurbo', 'Pony', 'SDXL 1.0'])(
    'the auction a %s LoRA routes to accepts it',
    (baseModel) => {
      const key = into(baseModel)!;
      expect(lora(key)).toContain(baseModel);
    }
  );
});
