import { describe, expect, it } from 'vitest';
import { isVimeoOrigin, readVimeoPlayerMessage } from '../vimeo-player-message';

describe('readVimeoPlayerMessage', () => {
  it('reads ready as an object or a JSON string', () => {
    expect(readVimeoPlayerMessage({ event: 'ready', player_id: 'x' })).toBe('ready');
    expect(readVimeoPlayerMessage('{"event":"ready"}')).toBe('ready');
  });

  it('does not take a ping answer for ready', () => {
    // Vimeo's unavailable-video page could answer one; only the player's own `ready` cancels the fallback.
    expect(readVimeoPlayerMessage({ method: 'ping' })).toBeNull();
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
    expect(isVimeoOrigin('https://vimeo.com')).toBe(false);
  });
});
