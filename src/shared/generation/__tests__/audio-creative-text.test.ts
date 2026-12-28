import { describe, expect, it } from 'vitest';
import { audioAuditTextOf } from '../audio-creative-text';

// The submit audit moderates exactly this text, so a field missing here reaches the audio model
// unmoderated.
describe('audioAuditTextOf', () => {
  it('joins the prompt and the words to speak', () => {
    expect(audioAuditTextOf({ prompt: 'a calm voice', speechText: 'hello there' })).toBe(
      'a calm voice\nhello there'
    );
  });

  it('joins every non-blank creative field', () => {
    expect(audioAuditTextOf({ lyrics: 'la la', speechText: 'hi' })).toBe('la la\nhi');
    expect(audioAuditTextOf({ prompt: 'folk', lyrics: '  ', speechText: 'hi' })).toBe('folk\nhi');
  });

  it('is undefined when there are no words to sing or speak', () => {
    expect(audioAuditTextOf({ prompt: 'rain' })).toBeUndefined();
  });
});
