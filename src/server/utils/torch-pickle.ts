import type * as yauzl from 'yauzl';
import {
  directoryOf,
  openArchive,
  rangeZipSource,
  torchArchiveDataPkl,
} from '~/server/utils/service-deal-zip';
import type { FetchLike, ModelTensorInfo } from '~/utils/model-tensor-metadata';
import { fetchByteRange, ModelFileFetchError } from '~/utils/model-tensor-metadata';

/**
 * Reads the tensor names, dtypes and shapes of a `torch.save` state dict from its pickle, without
 * unpickling it: the bytes are tokenized, and a matcher that knows torch's layout builds plain
 * records from the tokens. Nothing is called, imported or constructed, and anything outside that
 * layout is refused.
 */

/** The file is not a state dict this reader takes. Not worth retrying: the bytes won't change. */
export class PickleReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PickleReadError';
  }
}

// Every opcode is at least a byte, so this also bounds the opcode count.
const MAX_PICKLE_BYTES = 1024 * 1024;
const MAX_STACK = 10_000;
const MAX_MEMO = 200_000;
const MAX_DICT_DEPTH = 8;
const MAX_TUPLE_DEPTH = 4;
const MAX_TUPLE_ELEMENTS = 64;
const MAX_DIMS = 8;
const MAX_TENSORS = 50_000;
const MAX_ZIP_ENTRIES = 50_000;
// The archive is read in blocks this size, so its directory costs a GET or two, not two per entry.
const READ_BLOCK_BYTES = 256 * 1024;
// Bounds what yauzl holds while it walks a directory: names and extra fields, as well as GETs.
const MAX_ARCHIVE_READ_BYTES = 8 * 1024 * 1024;

/** How an opcode's argument is encoded (pickletools' names). */
type ArgKind =
  | 'none'
  | 'uint1'
  | 'uint2'
  | 'int4'
  | 'uint4'
  | 'uint8'
  | 'decimalnl_short'
  | 'decimalnl_long'
  | 'floatnl'
  | 'float8'
  | 'long1'
  | 'long4'
  | 'string1'
  | 'string4'
  | 'bytes1'
  | 'bytes4'
  | 'bytes8'
  | 'unicode1'
  | 'unicode4'
  | 'unicode8'
  | 'stringnl'
  | 'stringnl_noescape'
  | 'stringnl_noescape_pair'
  | 'unicodenl';

const OPCODES: Record<number, [string, ArgKind]> = {
  0x28: ['MARK', 'none'],
  0x2e: ['STOP', 'none'],
  0x30: ['POP', 'none'],
  0x31: ['POP_MARK', 'none'],
  0x32: ['DUP', 'none'],
  0x46: ['FLOAT', 'floatnl'],
  0x49: ['INT', 'decimalnl_short'],
  0x4a: ['BININT', 'int4'],
  0x4b: ['BININT1', 'uint1'],
  0x4c: ['LONG', 'decimalnl_long'],
  0x4d: ['BININT2', 'uint2'],
  0x4e: ['NONE', 'none'],
  0x50: ['PERSID', 'stringnl_noescape'],
  0x51: ['BINPERSID', 'none'],
  0x52: ['REDUCE', 'none'],
  0x53: ['STRING', 'stringnl'],
  0x54: ['BINSTRING', 'string4'],
  0x55: ['SHORT_BINSTRING', 'string1'],
  0x56: ['UNICODE', 'unicodenl'],
  0x58: ['BINUNICODE', 'unicode4'],
  0x61: ['APPEND', 'none'],
  0x62: ['BUILD', 'none'],
  0x63: ['GLOBAL', 'stringnl_noescape_pair'],
  0x64: ['DICT', 'none'],
  0x7d: ['EMPTY_DICT', 'none'],
  0x65: ['APPENDS', 'none'],
  0x67: ['GET', 'decimalnl_short'],
  0x68: ['BINGET', 'uint1'],
  0x69: ['INST', 'stringnl_noescape_pair'],
  0x6a: ['LONG_BINGET', 'uint4'],
  0x6c: ['LIST', 'none'],
  0x5d: ['EMPTY_LIST', 'none'],
  0x6f: ['OBJ', 'none'],
  0x70: ['PUT', 'decimalnl_short'],
  0x71: ['BINPUT', 'uint1'],
  0x72: ['LONG_BINPUT', 'uint4'],
  0x73: ['SETITEM', 'none'],
  0x74: ['TUPLE', 'none'],
  0x29: ['EMPTY_TUPLE', 'none'],
  0x75: ['SETITEMS', 'none'],
  0x47: ['BINFLOAT', 'float8'],
  0x80: ['PROTO', 'uint1'],
  0x81: ['NEWOBJ', 'none'],
  0x82: ['EXT1', 'uint1'],
  0x83: ['EXT2', 'uint2'],
  0x84: ['EXT4', 'int4'],
  0x85: ['TUPLE1', 'none'],
  0x86: ['TUPLE2', 'none'],
  0x87: ['TUPLE3', 'none'],
  0x88: ['NEWTRUE', 'none'],
  0x89: ['NEWFALSE', 'none'],
  0x8a: ['LONG1', 'long1'],
  0x8b: ['LONG4', 'long4'],
  0x42: ['BINBYTES', 'bytes4'],
  0x43: ['SHORT_BINBYTES', 'bytes1'],
  0x8c: ['SHORT_BINUNICODE', 'unicode1'],
  0x8d: ['BINUNICODE8', 'unicode8'],
  0x8e: ['BINBYTES8', 'bytes8'],
  0x8f: ['EMPTY_SET', 'none'],
  0x90: ['ADDITEMS', 'none'],
  0x91: ['FROZENSET', 'none'],
  0x92: ['NEWOBJ_EX', 'none'],
  0x93: ['STACK_GLOBAL', 'none'],
  0x94: ['MEMOIZE', 'none'],
  0x95: ['FRAME', 'uint8'],
  0x96: ['BYTEARRAY8', 'bytes8'],
  0x97: ['NEXT_BUFFER', 'none'],
  0x98: ['READONLY_BUFFER', 'none'],
};

/**
 * An opcode's argument: a decoded primitive, or for bytes and LONG arguments only their length.
 * A LONG is never decoded, so a huge one costs nothing.
 */
export type PickleArg = null | number | string | { byteLength: number };
export type PickleToken = { op: string; arg: PickleArg };

const utf8 = new TextDecoder('utf-8', { fatal: true });
const latin1 = new TextDecoder('latin1');

/** The opcodes of one pickle, up to its STOP. Builds nothing; bytes after STOP are ignored. */
export function* tokenizePickle(bytes: Uint8Array): Generator<PickleToken> {
  if (bytes.length > MAX_PICKLE_BYTES) throw new PickleReadError('pickle too large');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;

  const take = (length: number) => {
    if (!Number.isSafeInteger(length) || length < 0 || at + length > bytes.length)
      throw new PickleReadError('pickle argument runs past the end');
    const start = at;
    at += length;
    return start;
  };
  const line = () => {
    const end = bytes.indexOf(0x0a, at);
    if (end < 0) throw new PickleReadError('pickle argument runs past the end');
    const text = latin1.decode(bytes.subarray(at, end));
    at = end + 1;
    return text;
  };
  const uint64 = () => {
    const start = take(8);
    const value = view.getUint32(start + 4, true) * 2 ** 32 + view.getUint32(start, true);
    if (!Number.isSafeInteger(value)) throw new PickleReadError('pickle length out of range');
    return value;
  };
  const skipped = (length: number) => {
    take(length);
    return { byteLength: length };
  };
  const text = (length: number) => {
    const start = take(length);
    return utf8.decode(bytes.subarray(start, start + length));
  };

  while (true) {
    const code = bytes[take(1)];
    const opcode = OPCODES[code];
    if (!opcode) throw new PickleReadError(`unknown pickle opcode 0x${code.toString(16)}`);
    const [op, kind] = opcode;

    let arg: PickleArg = null;
    switch (kind) {
      case 'none':
        break;
      case 'uint1':
        arg = bytes[take(1)];
        break;
      case 'uint2':
        arg = view.getUint16(take(2), true);
        break;
      case 'int4':
        arg = view.getInt32(take(4), true);
        break;
      case 'uint4':
        arg = view.getUint32(take(4), true);
        break;
      case 'uint8':
        arg = uint64();
        break;
      case 'decimalnl_short': {
        const value = line();
        if (!/^-?\d{1,15}$/.test(value)) throw new PickleReadError('pickle integer out of range');
        arg = Number(value);
        break;
      }
      case 'decimalnl_long':
        arg = { byteLength: line().length };
        break;
      case 'floatnl':
        arg = Number(line());
        break;
      case 'float8':
        arg = view.getFloat64(take(8), false);
        break;
      case 'long1':
      case 'bytes1':
        arg = skipped(bytes[take(1)]);
        break;
      case 'long4':
      case 'string4':
        arg = skipped(view.getInt32(take(4), true));
        break;
      case 'bytes4':
        arg = skipped(view.getUint32(take(4), true));
        break;
      case 'bytes8':
        arg = skipped(uint64());
        break;
      case 'string1':
        arg = skipped(bytes[take(1)]);
        break;
      case 'unicode1':
        arg = text(bytes[take(1)]);
        break;
      case 'unicode4':
        arg = text(view.getUint32(take(4), true));
        break;
      case 'unicode8':
        arg = text(uint64());
        break;
      case 'stringnl':
      case 'stringnl_noescape':
      case 'unicodenl':
        arg = line();
        break;
      case 'stringnl_noescape_pair':
        arg = `${line()} ${line()}`;
        break;
    }
    yield { op, arg };
    if (op === 'STOP') return;
  }
}

type Global = { kind: 'global'; module: string; name: string };
type Storage = { kind: 'storage'; dtype: string };
type Tensor = { kind: 'tensor'; dtype: string; shape: number[] };
type Dict = { kind: 'dict'; entries: Map<string, Value>; depth: number };
/** `elements` counts the leaves of nested tuples, so a tuple shared through the memo stays small. */
type Tuple = { kind: 'tuple'; items: Value[]; elements: number; depth: number };
/** A LONG or a float: kept as a placeholder, never as a number a shape could use. */
type Opaque = { kind: 'opaque' };
type Value = null | boolean | number | string | Opaque | Global | Storage | Tensor | Dict | Tuple;

/** What torch.save writes a storage's class as, and the safetensors dtype it holds. */
const STORAGE_DTYPES: Record<string, string> = {
  FloatStorage: 'F32',
  HalfStorage: 'F16',
  BFloat16Storage: 'BF16',
  DoubleStorage: 'F64',
  LongStorage: 'I64',
  IntStorage: 'I32',
  ShortStorage: 'I16',
  CharStorage: 'I8',
  ByteStorage: 'U8',
  BoolStorage: 'BOOL',
};
const DTYPE_BYTES: Record<string, number> = {
  F64: 8,
  F32: 4,
  F16: 2,
  BF16: 2,
  I64: 8,
  I32: 4,
  I16: 2,
  I8: 1,
  U8: 1,
  BOOL: 1,
};

/** The globals a weights-only load of a state dict needs. Any other refuses the file. */
function isAllowedGlobal(module: string, name: string) {
  if (module === 'torch._utils')
    return name === '_rebuild_tensor_v2' || name === '_rebuild_parameter';
  if (module === 'torch') return Object.hasOwn(STORAGE_DTYPES, name);
  return module === 'collections' && name === 'OrderedDict';
}

/** The keys spandrel's `canonicalize_state_dict` unwraps, in its order. */
const STATE_DICT_KEYS = [
  'model_state_dict',
  'state_dict',
  'params_ema',
  'params-ema',
  'params',
  'model',
  'net',
];

const isRecord = <K extends string>(value: Value, kind: K): value is Extract<Value, { kind: K }> =>
  typeof value === 'object' && value !== null && value.kind === kind;

const newDict = (): Dict => ({ kind: 'dict', entries: new Map(), depth: 1 });

function newTuple(items: Value[]): Tuple {
  let elements = 0;
  let depth = 1;
  for (const item of items) {
    if (isRecord(item, 'tuple')) {
      elements += item.elements;
      depth = Math.max(depth, item.depth + 1);
    } else elements++;
  }
  if (depth > MAX_TUPLE_DEPTH || elements > MAX_TUPLE_ELEMENTS)
    throw new PickleReadError('pickle tuple too large');
  return { kind: 'tuple', items, elements, depth };
}

/** A shape or stride: a flat tuple of a few non-negative integers. */
function dims(value: Value) {
  if (!isRecord(value, 'tuple') || value.items.length > MAX_DIMS)
    throw new PickleReadError('pickle tensor shape is not a shape');
  return value.items.map((item) => {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 0)
      throw new PickleReadError('pickle tensor shape is not a shape');
    return item;
  });
}

const isNonNegativeInt = (value: Value) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * The tensors of the state dict a `torch.save` pickle holds, picked the way spandrel picks it.
 * Throws PickleReadError for anything else, including a dict that holds no tensors.
 */
export function readTorchStateDict(tokens: Iterable<PickleToken>): ModelTensorInfo[] {
  try {
    return matchStateDict(tokens);
  } catch (error) {
    // A malformed file must never pass for a network failure (a TypeError is retried).
    if (error instanceof PickleReadError) throw error;
    throw new PickleReadError(`unreadable pickle: ${(error as Error)?.message ?? error}`);
  }
}

function matchStateDict(tokens: Iterable<PickleToken>): ModelTensorInfo[] {
  const stack: Value[] = [];
  const marks: number[] = [];
  const memo = new Map<number, Value>();
  let tensors = 0;

  const floor = () => marks[marks.length - 1] ?? 0;
  const push = (value: Value) => {
    if (stack.push(value) > MAX_STACK) throw new PickleReadError('pickle stack too deep');
  };
  const pop = () => {
    if (stack.length <= floor()) throw new PickleReadError('pickle stack underflow');
    return stack.pop() as Value;
  };
  const top = () => {
    if (stack.length <= floor()) throw new PickleReadError('pickle stack underflow');
    return stack[stack.length - 1];
  };
  const popMark = () => {
    const at = marks.pop();
    if (at === undefined) throw new PickleReadError('pickle mark missing');
    return stack.splice(at);
  };
  const remember = (key: number, value: Value) => {
    memo.set(key, value);
    if (memo.size > MAX_MEMO) throw new PickleReadError('pickle memo too large');
  };
  const recall = (key: PickleArg) => {
    if (typeof key !== 'number' || !memo.has(key)) throw new PickleReadError('pickle memo miss');
    return memo.get(key) as Value;
  };
  const global = (module: unknown, name: unknown): Global => {
    if (typeof module !== 'string' || typeof name !== 'string' || !isAllowedGlobal(module, name))
      throw new PickleReadError(`pickle global not allowed: ${String(module)} ${String(name)}`);
    return { kind: 'global', module, name };
  };
  const setItem = (dict: Value, key: Value, value: Value) => {
    if (!isRecord(dict, 'dict') || typeof key !== 'string')
      throw new PickleReadError('pickle item set on something other than a dict');
    if (isRecord(value, 'dict')) dict.depth = Math.max(dict.depth, value.depth + 1);
    if (dict.depth > MAX_DICT_DEPTH) throw new PickleReadError('pickle dicts nested too deep');
    dict.entries.set(key, value);
  };
  const reduce = (fn: Value, args: Value): Value => {
    if (!isRecord(fn, 'global') || !isRecord(args, 'tuple'))
      throw new PickleReadError('pickle call not allowed');
    const [first, offset, shape, stride] = args.items;
    if (fn.module !== (fn.name === 'OrderedDict' ? 'collections' : 'torch._utils'))
      throw new PickleReadError(`pickle call not allowed: ${fn.module} ${fn.name}`);
    switch (fn.name) {
      case '_rebuild_tensor_v2': {
        if (!isRecord(first, 'storage') || !isNonNegativeInt(offset))
          throw new PickleReadError('pickle tensor is not a tensor');
        dims(stride);
        if (++tensors > MAX_TENSORS) throw new PickleReadError('pickle has too many tensors');
        return { kind: 'tensor', dtype: first.dtype, shape: dims(shape) };
      }
      case '_rebuild_parameter':
        if (!isRecord(first, 'tensor'))
          throw new PickleReadError('pickle parameter is not a tensor');
        return first;
      case 'OrderedDict':
        if (args.items.length) throw new PickleReadError('pickle OrderedDict with arguments');
        return newDict();
      default:
        throw new PickleReadError(`pickle call not allowed: ${fn.module} ${fn.name}`);
    }
  };

  let result: Value | undefined;
  for (const { op, arg } of tokens) {
    switch (op) {
      case 'PROTO':
        if (typeof arg !== 'number' || arg > 5)
          throw new PickleReadError('pickle protocol unknown');
        break;
      case 'FRAME':
        break;
      case 'MARK':
        if (marks.push(stack.length) > MAX_STACK)
          throw new PickleReadError('pickle stack too deep');
        break;
      case 'GLOBAL': {
        const [module, name] = String(arg).split(' ');
        push(global(module, name));
        break;
      }
      case 'STACK_GLOBAL': {
        const name = pop();
        push(global(pop(), name));
        break;
      }
      case 'BINPUT':
      case 'LONG_BINPUT':
      case 'PUT':
        remember(arg as number, top());
        break;
      case 'MEMOIZE':
        remember(memo.size, top());
        break;
      case 'BINGET':
      case 'LONG_BINGET':
      case 'GET':
        push(recall(arg));
        break;
      case 'EMPTY_DICT':
        push(newDict());
        break;
      case 'EMPTY_TUPLE':
        push(newTuple([]));
        break;
      case 'TUPLE':
        push(newTuple(popMark()));
        break;
      case 'TUPLE1':
      case 'TUPLE2':
      case 'TUPLE3': {
        const items = Array.from({ length: Number(op[5]) }, pop).reverse();
        push(newTuple(items));
        break;
      }
      case 'BINUNICODE':
      case 'SHORT_BINUNICODE':
      case 'BINUNICODE8':
      case 'BININT':
      case 'BININT1':
      case 'BININT2':
        push(arg as string | number);
        break;
      case 'LONG':
      case 'LONG1':
      case 'LONG4':
      case 'BINFLOAT':
        push({ kind: 'opaque' });
        break;
      case 'NONE':
        push(null);
        break;
      case 'NEWTRUE':
        push(true);
        break;
      case 'NEWFALSE':
        push(false);
        break;
      case 'BINPERSID': {
        const id = pop();
        const [tag, storage, key, location, numel] = isRecord(id, 'tuple') ? id.items : [];
        if (
          !isRecord(id, 'tuple') ||
          id.items.length !== 5 ||
          tag !== 'storage' ||
          !isRecord(storage, 'global') ||
          storage.module !== 'torch' ||
          typeof key !== 'string' ||
          typeof location !== 'string' ||
          !isNonNegativeInt(numel)
        )
          throw new PickleReadError('pickle persistent id is not a storage');
        push({ kind: 'storage', dtype: STORAGE_DTYPES[storage.name] });
        break;
      }
      case 'REDUCE': {
        const args = pop();
        push(reduce(pop(), args));
        break;
      }
      case 'BUILD': {
        pop();
        const target = top();
        if (!isRecord(target, 'dict') && !isRecord(target, 'tensor'))
          throw new PickleReadError('pickle state set on something other than a dict or tensor');
        break;
      }
      case 'SETITEM': {
        const value = pop();
        const key = pop();
        setItem(top(), key, value);
        break;
      }
      case 'SETITEMS': {
        const items = popMark();
        if (items.length % 2) throw new PickleReadError('pickle SETITEMS with an odd count');
        const dict = top();
        for (let i = 0; i < items.length; i += 2) setItem(dict, items[i], items[i + 1]);
        break;
      }
      case 'STOP':
        result = pop();
        break;
      default:
        throw new PickleReadError(`pickle opcode not allowed: ${op}`);
    }
  }
  if (result === undefined) throw new PickleReadError('pickle ends before STOP');
  if (stack.length || marks.length) throw new PickleReadError('pickle leaves values behind');
  if (!isRecord(result, 'dict')) throw new PickleReadError('pickle is not a state dict');

  // ComfyUI's load_torch_file unwraps first; spandrel's canonicalize_state_dict then runs on that.
  let dict = result;
  const loaded = dict.entries.get('state_dict');
  const [lone] = dict.entries.size === 1 ? dict.entries.values() : [];
  if (loaded !== undefined && isRecord(loaded, 'dict')) dict = loaded;
  else if (lone !== undefined && isRecord(lone, 'dict')) dict = lone;
  for (const key of STATE_DICT_KEYS) {
    const value = dict.entries.get(key);
    if (value !== undefined && isRecord(value, 'dict')) {
      dict = value;
      break;
    }
  }
  if (dict.entries.size === 1) {
    const [only] = dict.entries.values();
    if (isRecord(only, 'dict')) dict = only;
  }

  const out: ModelTensorInfo[] = [];
  for (const [name, value] of dict.entries) {
    if (!isRecord(value, 'tensor')) continue;
    const sizeBytes = value.shape.reduce(
      (product, size) => product * size,
      DTYPE_BYTES[value.dtype]
    );
    if (!Number.isSafeInteger(sizeBytes)) throw new PickleReadError('pickle tensor too large');
    out.push({ name, shape: value.shape, dtype: value.dtype, sizeBytes });
  }
  if (!out.length) throw new PickleReadError('pickle state dict holds no tensors');
  return out;
}

/** The file's real size, which `sizeKB` only rounds: yauzl finds the directory from the end. */
async function fileSize(url: string, signal: AbortSignal | undefined, fetchImpl: FetchLike) {
  const response = await fetchImpl(url, { headers: { Range: 'bytes=0-0' }, signal });
  await response.body?.cancel().catch(() => undefined);
  if (!response.ok)
    throw new ModelFileFetchError(
      `Failed to fetch model file: ${response.status}`,
      response.status
    );
  if (response.status !== 206 && response.headers.get('content-type')?.startsWith('text/'))
    throw new ModelFileFetchError('Model host answered with a page, not the file', response.status);
  const size = Number(
    response.status === 206
      ? /\/(\d+)$/.exec(response.headers.get('content-range') ?? '')?.[1]
      : response.headers.get('content-length')
  );
  if (!Number.isSafeInteger(size) || size <= 0)
    throw new ModelFileFetchError('Model host gave no file size');
  return size;
}

function readStoredEntry(zipfile: yauzl.ZipFile, entry: yauzl.Entry) {
  return new Promise<Buffer>((resolve, reject) =>
    zipfile.openReadStream(entry, (error, stream) => {
      if (error || !stream) return reject(error ?? new PickleReadError('data.pkl unreadable'));
      const chunks: Buffer[] = [];
      let length = 0;
      stream.on('data', (chunk: Buffer) => {
        length += chunk.length;
        if (length > entry.uncompressedSize) {
          stream.destroy();
          return reject(new PickleReadError('data.pkl longer than its directory entry says'));
        }
        chunks.push(chunk);
      });
      stream.on('error', reject);
      stream.on('end', () =>
        length === entry.uncompressedSize
          ? resolve(Buffer.concat(chunks))
          : reject(new PickleReadError('data.pkl shorter than its directory entry says'))
      );
    })
  );
}

/**
 * The state dict tensors of a torch zip checkpoint at `url`, read with ranged GETs: the zip's
 * directory, then its stored `data.pkl`. A legacy (pre-zip) torch file is refused.
 */
export async function readTorchPickleTensors({
  url,
  signal,
  fetchImpl = fetch,
}: {
  url: string;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
}): Promise<ModelTensorInfo[]> {
  const size = await fileSize(url, signal, fetchImpl);
  // yauzl reports any failed read as a bad archive; a host failure must stay one.
  let fetchFailure: unknown;
  let requested = 0;
  const blocks = new Map<number, Promise<Uint8Array>>();
  const block = (index: number) => {
    let bytes = blocks.get(index);
    if (!bytes) {
      const start = index * READ_BLOCK_BYTES;
      const end = Math.min(size, start + READ_BLOCK_BYTES);
      requested += end - start;
      if (requested > MAX_ARCHIVE_READ_BYTES)
        throw new PickleReadError('archive too large to read');
      bytes = fetchByteRange(url, start, end - 1, { signal, fetchImpl }).catch((error) => {
        fetchFailure ??= error;
        throw error;
      });
      blocks.set(index, bytes);
    }
    return bytes;
  };
  const source = rangeZipSource(size, async (start, end) => {
    const first = Math.floor(start / READ_BLOCK_BYTES);
    const parts = await Promise.all(
      Array.from({ length: Math.floor((end - 1) / READ_BLOCK_BYTES) - first + 1 }, (_, i) =>
        block(first + i)
      )
    );
    const offset = start - first * READ_BLOCK_BYTES;
    return Buffer.concat(parts).subarray(offset, offset + end - start);
  });
  const failed = (error: unknown) =>
    fetchFailure ??
    (error instanceof PickleReadError ? error : new PickleReadError('not a torch zip'));

  let zipfile: yauzl.ZipFile;
  try {
    zipfile = await openArchive(source);
  } catch (error) {
    throw failed(error);
  }
  let data: Buffer;
  try {
    const entries = await directoryOf(zipfile, MAX_ZIP_ENTRIES);
    const path = torchArchiveDataPkl(entries.map((entry) => entry.fileName));
    const matching = entries.filter((entry) => entry.fileName === path);
    if (!path || matching.length !== 1) throw new PickleReadError('not a torch zip');
    const [entry] = matching;
    if (entry.compressionMethod !== 0 || entry.compressedSize !== entry.uncompressedSize)
      throw new PickleReadError('data.pkl is compressed');
    // Checked before the read: yauzl asks for the declared size in one range.
    if (entry.uncompressedSize > MAX_PICKLE_BYTES) throw new PickleReadError('pickle too large');
    data = await readStoredEntry(zipfile, entry);
  } catch (error) {
    throw failed(error);
  } finally {
    zipfile.close();
  }
  return readTorchStateDict(tokenizePickle(data));
}
