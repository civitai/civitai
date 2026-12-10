import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { buildZip } from '~/server/utils/__tests__/zip-fixture';
import {
  PickleReadError,
  readTorchPickleTensors,
  readTorchStateDict,
  tokenizePickle,
} from '~/server/utils/torch-pickle';
import { analyzeModelTensors, isTransientTensorReadError } from '~/utils/model-tensor-metadata';

// data.pkl of two Real-ESRGAN release weights, unmodified (see NOTICE).
const fixture = (name: string) =>
  readFileSync(join(__dirname, 'fixtures/torch-pickle', `${name}.data.pkl`));
const ANIMEVIDEO = fixture('realesr-animevideov3');
const X4PLUS = fixture('RealESRGAN_x4plus');

const read = (bytes: Uint8Array) => readTorchStateDict(tokenizePickle(bytes));
const summarise = (bytes: Uint8Array) =>
  analyzeModelTensors('PickleTensor', read(bytes), { estimateVram: false });

// A pickle writer for the cases torch never writes.
const op = (...parts: (number | string | Buffer)[]) =>
  Buffer.concat(
    parts.map((part) =>
      typeof part === 'number'
        ? Buffer.from([part])
        : typeof part === 'string'
        ? Buffer.from(part, 'latin1')
        : part
    )
  );
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const str = (s: string) => op('X', u32(Buffer.byteLength(s)), Buffer.from(s));
const int = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32LE(n);
  return op('J', b);
};
const global = (module: string, name: string) => op('c', `${module}\n${name}\n`);
const tuple = (...items: (number | string | Buffer)[]) => op('(', ...items, 't');
const orderedDict = op(global('collections', 'OrderedDict'), ')', 'R');
const tensor = (storage: string, shape: Buffer[], { stride = shape } = {}) =>
  op(
    global('torch._utils', '_rebuild_tensor_v2'),
    tuple(
      op(tuple(str('storage'), global('torch', storage), str('0'), str('cpu'), int(1)), 'Q'),
      int(0),
      tuple(...shape),
      tuple(...stride),
      0x89,
      orderedDict
    ),
    'R'
  );
const dict = (entries: [string, Buffer][]) =>
  op('}', '(', ...entries.flatMap(([key, value]) => [str(key), value]), 'u');
const pickle = (...body: (number | string | Buffer)[]) => op(0x80, 2, ...body, '.');

const expectRefused = (bytes: Uint8Array, message?: RegExp, withinMs = 2000) => {
  const started = performance.now();
  let error: unknown;
  try {
    read(bytes);
  } catch (caught) {
    error = caught;
  }
  expect(performance.now() - started).toBeLessThan(withinMs);
  expect(error).toBeInstanceOf(PickleReadError);
  if (message) expect((error as Error).message).toMatch(message);
};

describe('readTorchStateDict on real checkpoints', () => {
  it('reads realesr-animevideov3 as Compact, every tensor fp32', () => {
    const names = Array.from({ length: 35 }, (_, i) =>
      i % 2 ? [`body.${i}.weight`] : [`body.${i}.weight`, `body.${i}.bias`]
    ).flat();
    const tensors = read(ANIMEVIDEO);
    expect(tensors.map(({ name }) => name).sort()).toEqual(names.sort());
    expect(new Set(tensors.map(({ dtype }) => dtype))).toEqual(new Set(['F32']));
    expect(tensors.find(({ name }) => name === 'body.0.weight')).toMatchObject({
      shape: [64, 3, 3, 3],
      sizeBytes: 64 * 3 * 3 * 3 * 4,
    });
    expect(summarise(ANIMEVIDEO)).toMatchObject({
      upscalerArchitecture: 'Compact',
      precision: 'fp32',
    });
  });

  it('reads RealESRGAN_x4plus through its params_ema as ESRGAN', () => {
    expect(summarise(X4PLUS)).toMatchObject({
      tensorCount: 702,
      upscalerArchitecture: 'ESRGAN',
      precision: 'fp32',
    });
  });
});

describe('readTorchStateDict picks one dict the way spandrel does', () => {
  const HAT = [
    'relative_position_index_SA',
    'layers.0.residual_group.blocks.0.conv_block.cab.0.weight',
    'layers.0.residual_group.overlap_attn.qkv.weight',
  ];

  it('ignores a decoy dict beside params_ema, for the network and for precision', () => {
    const bytes = pickle(
      dict([
        ['params_ema', dict(HAT.map((name) => [name, tensor('HalfStorage', [int(4), int(4)])]))],
        [
          'params',
          dict([
            ['body.0.weight', tensor('FloatStorage', [int(1024), int(1024)])],
            ['body.1.weight', tensor('FloatStorage', [int(4)])],
          ]),
        ],
      ])
    );
    const summary = summarise(bytes);
    expect(read(bytes).map(({ name }) => name)).toEqual(HAT);
    expect(summary).toMatchObject({ upscalerArchitecture: 'HAT', precision: 'fp16' });
  });

  it("takes state_dict before spandrel's keys, as the loader does", () => {
    const bytes = pickle(
      dict([
        ['model_state_dict', dict([['body.0.weight', tensor('FloatStorage', [int(4)])]])],
        ['state_dict', dict(HAT.map((name) => [name, tensor('FloatStorage', [int(4)])]))],
      ])
    );
    expect(read(bytes).map(({ name }) => name)).toEqual(HAT);
  });

  it('unwraps a dict holding a single dict', () => {
    const bytes = pickle(
      dict([['generator', dict([['body.0.weight', tensor('FloatStorage', [int(4)])]])]])
    );
    expect(read(bytes).map(({ name }) => name)).toEqual(['body.0.weight']);
  });
});

describe('readTorchStateDict refuses anything else', () => {
  it.each([
    ['a call to os.system', pickle(global('os', 'system'), tuple(str('id')), 'R')],
    ['a stack global', pickle(str('os'), str('system'), 0x93, tuple(str('id')), 'R')],
    ['a call to a storage class', pickle(global('torch', 'FloatStorage'), ')', 'R')],
    ['a top level that is not a dict', pickle(tuple(int(1)))],
    ['a dict with no tensors', pickle(dict([['epoch', int(1)]]))],
    ['an unknown opcode', op(0x80, 2, 0xff)],
    ['a string running past the end', op(0x80, 2, 'X', u32(1000), 'abc')],
    ['a LONG4 claiming a gigabyte', op(0x80, 2, 0x8b, u32(1 << 30), '.')],
    ['a pickle with no STOP', op(0x80, 2, '}')],
    ['a shape with a negative size', pickle(dict([['w', tensor('FloatStorage', [int(-1)])]]))],
    [
      'a shape of floats',
      pickle(dict([['w', tensor('FloatStorage', [op('G', Buffer.alloc(8))])]])),
    ],
    ['a nested shape', pickle(dict([['w', tensor('FloatStorage', [tuple(int(1))])]]))],
  ])('%s', (_case, bytes) => expectRefused(bytes));

  // Each cap is asserted by its own reason: another check refusing the same input must not hide
  // the cap's removal.
  it.each([
    ['an unlisted global', pickle(dict([['x', global('builtins', 'eval')]])), /global not allowed/],
    ['a stack 10,001 deep', op(0x80, 2, Buffer.alloc(10_001, 'N'), '.'), /stack too deep/],
    [
      '9 nested dicts',
      pickle(Array.from({ length: 8 }).reduce<Buffer>((inner) => dict([['k', inner]]), op('}'))),
      /nested too deep/,
    ],
    ['an unknown protocol', op(0x80, 6, '}', '.'), /protocol unknown/],
    ['input over 1 MiB', Buffer.alloc(1024 * 1024 + 1, 'N'), /pickle too large/],
  ])('refuses %s for that reason', (_case, bytes, reason) => expectRefused(bytes, reason));

  it('refuses a pickle of more than 50,000 tensors', () => {
    const rebuild = op(
      global('torch._utils', '_rebuild_tensor_v2'),
      'q',
      0,
      tuple(
        op(
          tuple(str('storage'), global('torch', 'FloatStorage'), str('0'), str('cpu'), int(1)),
          'Q'
        ),
        int(0),
        tuple(int(1)),
        tuple(int(1)),
        0x89,
        orderedDict
      ),
      'q',
      1,
      '}',
      str('w'),
      'q',
      2
    );
    const tensors = Buffer.concat(
      Array.from({ length: 50_001 }, () => op('h', 0, 'h', 1, 'R', 's', 'h', 2))
    );
    expectRefused(op(0x80, 2, rebuild, tensors, '.'), /too many tensors/, 5000);
  });

  it('refuses a memo past 200,000 entries', () => {
    const puts = Array.from({ length: 200_001 }, (_, i) => op('r', u32(i)));
    // Near the 1 MiB cap, so it gets that size's time budget, not garbage's.
    expectRefused(op(0x80, 2, 'N', Buffer.concat(puts), '.'), /memo too large/, 5000);
  });

  it('refuses a tuple doubled through the memo before it grows', () => {
    // t = (); then t = (t, t) thirty times: 2^30 leaves in about 200 bytes.
    const doublings = Array.from({ length: 30 }, (_, i) => op('h', i, 'h', i, 0x86, 'q', i + 1));
    expectRefused(pickle(')', 'q', 0, ...doublings), /tuple too large/);
  });

  it('refuses every truncation of a real checkpoint, never returning part of it', () => {
    const cuts = [
      ...Array.from({ length: 256 }, (_, i) => i),
      ...Array.from({ length: Math.floor(X4PLUS.length / 1024) }, (_, i) => (i + 1) * 1024),
    ];
    for (const cut of cuts) expect(() => read(X4PLUS.subarray(0, cut))).toThrow(PickleReadError);
  });

  it('refuses random bytes', () => {
    let seed = 1;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % 256;
    for (let i = 0; i < 100; i++) expectRefused(Buffer.from(Array.from({ length: 512 }, next)));
  });
});

/** A host that serves `bytes` to ranged GETs, or fails the ones `fail` picks. */
const host =
  (bytes: Buffer, fail: (start: number) => boolean = () => false, gets = { count: 0 }) =>
  async (_url: string | URL | Request, init?: RequestInit) => {
    gets.count++;
    const [start, end] = (new Headers(init?.headers).get('range') ?? '')
      .replace('bytes=', '')
      .split('-')
      .map(Number);
    if (fail(start)) return new Response('unavailable', { status: 503 });
    return new Response(Uint8Array.from(bytes.subarray(start, end + 1)), {
      status: 206,
      headers: { 'content-range': `bytes ${start}-${end}/${bytes.length}` },
    });
  };

describe('readTorchPickleTensors', () => {
  const torchZip = (entries: Parameters<typeof buildZip>[0]) => buildZip(entries);
  const dataPkl = {
    name: 'archive/data.pkl',
    data: ANIMEVIDEO,
    method: 'store' as const,
    descriptor: true,
  };
  const others = [
    { name: 'archive/version', data: Buffer.from('3\n'), method: 'store' as const },
    { name: 'archive/data/0', data: Buffer.alloc(64), method: 'store' as const },
  ];
  const readZip = (bytes: Buffer, fail?: (start: number) => boolean) =>
    readTorchPickleTensors({ url: 'https://host.test/f', fetchImpl: host(bytes, fail) });

  it("reads a torch zip's data.pkl in a few ranged GETs, however many entries it has", async () => {
    const storages = Array.from({ length: 700 }, (_, i) => ({
      name: `archive/data/${i}`,
      data: Buffer.alloc(16),
      method: 'store' as const,
    }));
    const gets = { count: 0 };
    const bytes = torchZip([dataPkl, others[0], ...storages]);
    const tensors = await readTorchPickleTensors({
      url: 'https://host.test/f',
      fetchImpl: host(bytes, undefined, gets),
    });
    expect(tensors).toHaveLength(53);
    expect(gets.count).toBeLessThanOrEqual(4);
  });

  it.each([
    ['a deflated data.pkl', [{ ...dataPkl, method: 'deflate' as const }, ...others]],
    ['two roots', [dataPkl, { ...others[0], name: 'other/version' }]],
    ['no data.pkl', others],
    ['an entry torch never writes', [dataPkl, { ...others[0], name: 'archive/run.sh' }]],
  ])('refuses a zip with %s', async (_case, entries) => {
    await expect(readZip(torchZip(entries))).rejects.toThrow(PickleReadError);
  });

  it('refuses a file that is not a zip, as a legacy torch file is not', async () => {
    await expect(readZip(X4PLUS)).rejects.toThrow(PickleReadError);
  });

  it('reports a host failure mid-read as one, so the file is read again', async () => {
    const bytes = torchZip([dataPkl, ...others]);
    let reads = 0;
    const failure = await readZip(bytes, () => ++reads > 1).catch((error) => error);
    expect(failure).not.toBeInstanceOf(PickleReadError);
    expect(isTransientTensorReadError(failure)).toBe(true);
  });
});
