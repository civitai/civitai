import { describe, expect, it } from 'vitest';
import { canonicalJson } from '~/server/registry-adapter/jcs';

/**
 * RFC 8785 vectors. The number, sort, escape and nesting cases are ported from the dotnet
 * reference implementation's `JsonCanonicalizerTests` (civitai-registry-dotnet), so both signers
 * produce the same bytes; the member-order case is RFC 8785 section 3.2.3's own example.
 */
describe('canonicalJson (RFC 8785)', () => {
  it.each([
    [0, '0'],
    [-0, '0'],
    [10, '10'],
    [4.5, '4.5'],
    [0.002, '0.002'],
    [0.000001, '0.000001'],
    [1e-7, '1e-7'],
    [1e21, '1e+21'],
    [1e23, '1e+23'],
    [5e-324, '5e-324'],
    [-123.456, '-123.456'],
    // eslint-disable-next-line @typescript-eslint/no-loss-of-precision -- the vector is the rounding
    [333333333.33333329, '333333333.3333333'],
    [9007199254740992, '9007199254740992'],
  ])('formats %s as ECMAScript does: %s', (value, expected) => {
    expect(canonicalJson(value)).toBe(expected);
  });

  it('sorts members by UTF-16 code units', () => {
    expect(canonicalJson({ é: 1, a: 2, A: 3 })).toBe('{"A":3,"a":2,"é":1}');
  });

  it('🔴 sorts by UTF-16 code units, not code points (RFC 8785 3.2.3)', () => {
    const value = {
      '€': 'Euro Sign',
      '\r': 'Carriage Return',
      דּ: 'Hebrew Letter Dalet With Dagesh',
      '1': 'One',
      '😀': 'Emoji: Grinning Face',
      '\u0080': 'Control',
      ö: 'Latin Small Letter O With Diaeresis',
    };
    // A code-point sort would put U+FB33 before the emoji (U+1F600); UTF-16 puts D83D first. The
    // text, not Object.keys of it: that lists an integer-like key ("1") first whatever the text.
    expect(canonicalJson(value)).toBe(
      '{"\\r":"Carriage Return","1":"One","\u0080":"Control",' +
        '"\u00f6":"Latin Small Letter O With Diaeresis","\u20ac":"Euro Sign",' +
        '"\ud83d\ude00":"Emoji: Grinning Face","\ufb33":"Hebrew Letter Dalet With Dagesh"}'
    );
  });

  it('escapes strings minimally', () => {
    expect(canonicalJson({ text: '\b\t\n\f\r"\\\u0019é' })).toBe(
      '{"text":"\\b\\t\\n\\f\\r\\"\\\\\\u0019é"}'
    );
  });

  it('leaves U+2028, U+2029 and DEL unescaped', () => {
    const s = String.fromCharCode(0x2028, 0x2029, 0x7f);
    expect(canonicalJson(s)).toBe(`"${s}"`);
    expect(canonicalJson(s)).toHaveLength(5);
  });

  it('canonicalizes nested structures', () => {
    expect(canonicalJson({ b: [1.0, true, null, 'x'], a: { y: 'z', x: {} } })).toBe(
      '{"a":{"x":{},"y":"z"},"b":[1,true,null,"x"]}'
    );
  });

  it('keeps a surrogate pair', () => {
    expect(canonicalJson('😀')).toBe('"😀"');
  });

  it.each([
    ['a lone high surrogate', '\ud83d'],
    ['a lone low surrogate', 'x\ude00'],
    ['a reversed pair', '\ude00\ud83d'],
  ])('🔴 refuses %s, in a value or a member name', (_name, s) => {
    expect(() => canonicalJson(s)).toThrow(/lone surrogate/);
    expect(() => canonicalJson({ [s]: 1 })).toThrow(/lone surrogate/);
  });

  it.each([
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['-Infinity', -Infinity],
  ])('refuses %s', (_name, n) => {
    expect(() => canonicalJson({ n })).toThrow(/finite/);
  });

  it('drops an undefined member, as the wire JSON does', () => {
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
  });

  it.each([
    ['undefined at the top', undefined],
    ['undefined in an array', [1, undefined]],
    ['a function', { f: () => 1 }],
    ['a bigint', { n: BigInt(1) }],
    ['a Date', { d: new Date(0) }],
  ])('refuses %s', (_name, value) => {
    expect(() => canonicalJson(value)).toThrow(/JCS/);
  });
});
