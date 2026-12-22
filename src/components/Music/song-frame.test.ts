import { describe, expect, test } from 'vitest';
import { songFrame } from '~/components/Music/song-frame';

const gradient = 'linear-gradient(90deg, #1E90FF 0%, #00BFFF 100%)';

describe('a frame as a song wears it', () => {
  test('a drawn frame is worn as it is, on a card and a row', () => {
    const frame = { cssFrame: gradient, glow: true };
    expect(songFrame(frame)).toEqual(frame);
    expect(songFrame(frame, { row: true })).toEqual(frame);
  });

  test('lights on a drawn frame hang on a card, and a row drops them', () => {
    const garland = { cssFrame: gradient, lights: 8, color: 'red' };
    expect(songFrame(garland)).toEqual(garland);
    expect(songFrame(garland, { row: true })).toEqual({ cssFrame: gradient, color: 'red' });
  });

  test('lights alone are no frame, on a card or a row', () => {
    const lights = { lights: 4, color: 'blue', brightness: 0.5 };
    expect(songFrame(lights)).toBeUndefined();
    expect(songFrame(lights, { row: true })).toBeUndefined();
  });

  test('no frame is none', () => {
    expect(songFrame(undefined)).toBeUndefined();
    expect(songFrame(null)).toBeUndefined();
  });
});
