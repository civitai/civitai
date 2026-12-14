import { describe, expect, it } from 'vitest';
import { uploadProblem } from './upload';

describe('uploadProblem', () => {
  it('replaces a bare plain-text 5xx with a message that keeps the status', () => {
    expect(uploadProblem('Internal Server Error', 500)).toBe(
      "Upload failed (500): the server couldn't process this file. Retry, or try a different file."
    );
  });

  it('keeps the status of a non-500 server error', () => {
    expect(uploadProblem('Bad Gateway', 502)).toContain('Upload failed (502)');
  });

  it('still shows the body of a JSON error, even on a 5xx', () => {
    expect(uploadProblem(JSON.stringify({ detail: 'Video is too long' }), 500)).toBe(
      'Video is too long'
    );
    expect(
      uploadProblem(JSON.stringify({ message: 'Could not start the upload. Try again.' }), 502)
    ).toBe('Could not start the upload. Try again.');
  });

  it('still shows short plain text on a 4xx', () => {
    expect(uploadProblem('Unsupported Media Type', 415)).toBe('Unsupported Media Type');
  });
});
