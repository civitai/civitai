import { describe, expect, it } from 'vitest';
import { openItem, sealItem } from './feed-token';

describe('feed tokens', () => {
  it('round-trips an item for its player', () => {
    const sealedAt = new Date('2026-12-15T12:00:00.123Z');
    const token = sealItem('s', 7, { kind: 'hidden', id: 42 }, sealedAt);
    expect(openItem('s', 7, token)).toEqual({ kind: 'hidden', id: 42, sealedAt });
  });

  it('refuses another player, another secret and a tampered token', () => {
    const token = sealItem('s', 7, { kind: 'queue', id: 1 });
    expect(openItem('s', 8, token)).toBeNull();
    expect(openItem('other', 7, token)).toBeNull();
    // Flip a ciphertext bit: rewriting base64 chars can leave the decoded bytes unchanged.
    const raw = Buffer.from(token, 'base64url');
    raw[raw.length - 1] ^= 1;
    const tampered = raw.toString('base64url');
    expect(tampered).not.toBe(token);
    expect(openItem('s', 7, tampered)).toBeNull();
    expect(openItem('s', 7, 'nonsense')).toBeNull();
  });

  it('gives a check, a queue item and a yes/no question the same shape', () => {
    const a = sealItem('s', 7, { kind: 'hidden', id: 5 });
    const b = sealItem('s', 7, { kind: 'queue', id: 12345 });
    const c = sealItem('s', 7, { kind: 'yesno', id: 12345 });
    expect(openItem('s', 7, c)).toMatchObject({ kind: 'yesno', id: 12345 });
    expect(a).toHaveLength(c.length);
    expect(a).toHaveLength(b.length);
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});
