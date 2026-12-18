import { describe, expect, it } from 'vitest';
import { isVimeoOrigin, readVimeoPlayerMessage } from '../vimeo-player-message';

describe('readVimeoPlayerMessage', () => {
  it('reads ready as an object, a JSON string, or a ping answer', () => {
    expect(readVimeoPlayerMessage({ event: 'ready', player_id: 'x' })).toBe('ready');
    expect(readVimeoPlayerMessage('{"event":"ready"}')).toBe('ready');
    expect(readVimeoPlayerMessage({ method: 'ping' })).toBe('ready');
  });

  it('reads an error, and ignores anything else', () => {
    expect(readVimeoPlayerMessage({ event: 'error', data: { name: 'PrivacyError' } })).toBe(
      'error'
    );
    expect(readVimeoPlayerMessage({ event: 'timeupdate' })).toBeNull();
    expect(readVimeoPlayerMessage('not json')).toBeNull();
    expect(readVimeoPlayerMessage(null)).toBeNull();
  });
});

describe('isVimeoOrigin', () => {
  it('accepts the player origin only', () => {
    expect(isVimeoOrigin('https://player.vimeo.com')).toBe(true);
    expect(isVimeoOrigin('https://vimeo.com.evil.example')).toBe(false);
    expect(isVimeoOrigin('http://player.vimeo.com')).toBe(false);
  });
});
