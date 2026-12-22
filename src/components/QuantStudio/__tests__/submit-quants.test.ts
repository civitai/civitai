import { afterEach, describe, expect, it, vi } from 'vitest';
import { isSubmitHeld, submitQuants } from '~/components/QuantStudio/my-quants';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Answers each format's submit from `answers`; a missing entry is a dropped connection. */
function studioAnswers(answers: Record<string, Response | undefined>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const { format } = JSON.parse(String(init.body)) as { format: string };
      const answer = answers[format];
      if (!answer) throw new TypeError('Failed to fetch');
      return answer;
    })
  );
}

afterEach(() => vi.unstubAllGlobals());

// A paid submit that may have gone through must not be offered again, or the user pays twice.
describe('submitQuants', () => {
  it('keeps the quants that started when another submit gets no answer, and flags a possible charge', async () => {
    studioAnswers({ int8_convrot: json(200, { workflowId: 'wf-1', format: 'int8_convrot' }) });

    const result = await submitQuants(7, ['int8_convrot', 'fp8']);

    expect(result.started.map((q) => q.workflowId)).toEqual(['wf-1']);
    expect(result.failed).toHaveLength(1);
    expect(result.unconfirmed).toBe(true);
  });

  it('flags a possible charge when the Studio answers 5xx', async () => {
    studioAnswers({ fp8: json(502, { message: 'Bad gateway' }) });

    expect((await submitQuants(7, ['fp8'])).unconfirmed).toBe(true);
  });

  it('lets the user try again after a refusal, with the Studio message', async () => {
    studioAnswers({ fp8: json(403, { message: 'Not enough Buzz' }) });

    const result = await submitQuants(7, ['fp8']);

    expect(result.unconfirmed).toBe(false);
    expect(result.failed[0].message).toBe('Not enough Buzz');
  });

  it('holds a possibly charged format against a second paid submit, and releases a clear answer', async () => {
    studioAnswers({
      int8_convrot: json(200, { workflowId: 'wf-2', format: 'int8_convrot' }),
      fp8: json(502, { message: 'Bad gateway' }),
      int4: json(403, { message: 'Not enough Buzz' }),
    });

    const pending = submitQuants(8, ['int8_convrot', 'fp8', 'int4']);
    expect(isSubmitHeld(8, 'int4')).toBe(true);
    await pending;

    expect(isSubmitHeld(8, 'fp8')).toBe(true);
    expect(isSubmitHeld(8, 'int8_convrot')).toBe(false);
    expect(isSubmitHeld(8, 'int4')).toBe(false);
  });

  it('releases a possibly charged format after 15 minutes', async () => {
    vi.useFakeTimers();
    try {
      studioAnswers({ fp8: json(502, { message: 'Bad gateway' }) });
      await submitQuants(6, ['fp8']);

      vi.advanceTimersByTime(14 * 60 * 1000);
      expect(isSubmitHeld(6, 'fp8')).toBe(true);
      vi.advanceTimersByTime(60 * 1000);
      expect(isSubmitHeld(6, 'fp8')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
