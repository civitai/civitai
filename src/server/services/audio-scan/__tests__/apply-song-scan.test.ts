import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const pipeline = vi.hoisted(() => ({
  loadImageForScan: vi.fn(),
  resolveScanOutcome: vi.fn(),
  applyIngestionSideEffects: vi.fn(),
  markImageScanError: vi.fn(),
  sendIngestionSignal: vi.fn(),
  rerateSong: vi.fn(),
}));

vi.mock('~/server/services/image-scan-pipeline', async () => ({
  ...pipeline,
  extractFailedSteps: () => [],
}));
vi.mock('~/server/services/job-queue.service', () => ({ settleImageScanJobQueue: vi.fn() }));
const lyricsScan = vi.hoisted(() => ({
  submit: vi.fn(),
  submitTitle: vi.fn(),
  submitLanguage: vi.fn(),
}));
vi.mock('~/server/services/audio-scan/track-lyrics', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sendTrackLyricsScan: lyricsScan.submit,
  submitTrackLyricsScan: lyricsScan.submitTitle,
  submitTrackLyricsLanguageScan: lyricsScan.submitLanguage,
}));
const orchestrator = vi.hoisted(() => ({ align: vi.fn() }));
vi.mock('@civitai/orchestration-client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  invokeLyricsAlignmentStepTemplate: orchestrator.align,
}));

import { dbMock } from '~/__tests__/mocks/db.mock';
import {
  applySongLyricsVerdict,
  applySongScanResult,
} from '~/server/services/audio-scan/apply-song-scan';
import { settleImageScanJobQueue } from '~/server/services/job-queue.service';
import type { AudioScanParse } from '~/server/services/video-audio-scan.service';
import { BlockedReason, NsfwLevel } from '~/server/common/enums';

const song = (over: Record<string, unknown> = {}) => ({
  id: 7,
  userId: 2,
  type: 'audio',
  meta: {},
  metadata: { duration: 30 },
  nsfwLevelLocked: false,
  nsfwLevel: 0,
  ...over,
});

const scanned = (flagged: boolean): AudioScanParse => ({
  ok: true,
  flagged,
  hasAudio: true,
  result: {} as never,
});
const run = (parsed: AudioScanParse, image = song()) => {
  pipeline.loadImageForScan.mockResolvedValue(image);
  return applySongScanResult({ imageId: 7, workflowId: 'wf', parsed, steps: [] });
};
const withLyrics = (verdict?: { status: string; blocked?: boolean | null }) => {
  dbMock.dbWrite.trackLyrics.findUnique.mockResolvedValue({ imageId: 7 } as never);
  dbMock.dbWrite.entityModeration.findUnique.mockResolvedValue(
    (verdict ? { blocked: null, ...verdict } : null) as never
  );
};

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbWrite.trackLyrics.findUnique.mockResolvedValue(null);
  dbMock.dbWrite.entityModeration.findUnique.mockResolvedValue(null);
  dbMock.dbWrite.entityModeration.findMany.mockResolvedValue([]);
  pipeline.resolveScanOutcome.mockResolvedValue({ ingestion: 'Scanned', blockedFor: null });
  pipeline.markImageScanError.mockResolvedValue({ retryCount: 1, userId: 2, failureClass: 'x' });
  lyricsScan.submitTitle.mockResolvedValue({ id: 'wf-title' });
  lyricsScan.submitLanguage.mockResolvedValue({ id: 'wf-language' });
});

describe('a song the scan flagged', () => {
  it('is blocked, with the reason, through the shared writer', async () => {
    pipeline.resolveScanOutcome.mockResolvedValue({ ingestion: 'Blocked', blockedFor: 'tos' });

    await run(scanned(true));

    expect(pipeline.rerateSong).not.toHaveBeenCalled();

    expect(pipeline.resolveScanOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowId: 'wf',
        fixed: { nsfwLevel: NsfwLevel.Blocked, blockedFor: 'tos', minor: true },
      })
    );
    expect(pipeline.applyIngestionSideEffects).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: { ingestion: 'Blocked', blockedFor: 'tos' } })
    );
  });
});

describe('a song the scan did not flag', () => {
  it('is Scanned at PG through the shared writer, whose guards decide the rest', async () => {
    const image = song({ nsfwLevelLocked: true, nsfwLevel: 4 });

    await run(scanned(false), image);

    expect(pipeline.resolveScanOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        image: expect.objectContaining({ nsfwLevelLocked: true }),
        fixed: { nsfwLevel: NsfwLevel.PG },
      })
    );
    // The caller's own outcome, whose `refused` decides park or drop.
    expect(settleImageScanJobQueue).toHaveBeenCalledWith(
      7,
      await vi.mocked(pipeline.resolveScanOutcome).mock.results[0].value
    );
    expect(pipeline.applyIngestionSideEffects).toHaveBeenCalledTimes(1);
  });

  // A cover or language verdict landing while the song was being decided would otherwise be lost.
  it('is re-rated once its Scanned verdict is written', async () => {
    await run(scanned(false));

    expect(pipeline.rerateSong).toHaveBeenCalledTimes(1);
    expect(pipeline.rerateSong).toHaveBeenCalledWith(7);
    expect(pipeline.resolveScanOutcome.mock.invocationCallOrder[0]).toBeLessThan(
      pipeline.rerateSong.mock.invocationCallOrder[0]
    );
  });

  it('is cleared as an instrumental when the scan found no audio and none was stored', async () => {
    const noAudio: AudioScanParse = {
      ok: true,
      flagged: null,
      hasAudio: false,
      result: {} as never,
    };

    await run(noAudio);

    expect(pipeline.resolveScanOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ fixed: { nsfwLevel: NsfwLevel.PG } })
    );
  });
});

// A title-only song never waits on its title's verdict (docs/features/music.md "A song's rating").
describe('a song with a title and no lyrics', () => {
  it('is decided on its audio verdict, then sends its title to be scanned', async () => {
    await run(scanned(false), song({ metadata: { duration: 30, title: 'Solo' } }));

    expect(pipeline.resolveScanOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ fixed: { nsfwLevel: NsfwLevel.PG } })
    );
    expect(lyricsScan.submitTitle).toHaveBeenCalledWith({ imageId: 7 });
  });

  // The title scanned at the verdict is recorded on the song, so publishing it scans nothing more.
  it('is not scanned again at publish after its title was scanned at the verdict', async () => {
    const db = new PGlite();
    try {
      await db.exec(
        `CREATE TABLE "Image" (id int PRIMARY KEY, type text NOT NULL, metadata jsonb)`
      );
      await db.query(`INSERT INTO "Image" VALUES (7, 'audio', '{"duration":30,"title":"Solo"}')`);
      dbMock.dbWrite.$queryRaw.mockImplementation((async (
        strings: TemplateStringsArray,
        ...values: unknown[]
      ) => {
        const sql = Prisma.sql(strings, ...values);
        return (await db.query(sql.text, sql.values)).rows;
      }) as never);
      dbMock.dbWrite.image.findMany.mockResolvedValue([{ id: 7 }] as never);
      const { afterPostsPublish } = await import('~/server/services/post.service');

      await run(scanned(false), song({ metadata: { duration: 30, title: 'Solo' } }));
      await afterPostsPublish([{ postId: 1, userId: 2 }]);

      expect(lyricsScan.submitTitle).toHaveBeenCalledTimes(1);
    } finally {
      await db.close();
    }
  });

  // A submit that throws wrote no pending scan for the retry job: the title is left for publish.
  it('gives back its title claim when the title scan submit throws', async () => {
    const db = new PGlite();
    try {
      await db.exec(
        `CREATE TABLE "Image" (id int PRIMARY KEY, type text NOT NULL, metadata jsonb)`
      );
      await db.query(`INSERT INTO "Image" VALUES (7, 'audio', '{"duration":30,"title":"Solo"}')`);
      const run_ = async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = Prisma.sql(strings, ...values);
        return db.query(sql.text, sql.values);
      };
      dbMock.dbWrite.$queryRaw.mockImplementation(
        (async (strings: TemplateStringsArray, ...values: unknown[]) =>
          (await run_(strings, ...values)).rows) as never
      );
      dbMock.dbWrite.$executeRaw.mockImplementation(
        (async (strings: TemplateStringsArray, ...values: unknown[]) =>
          (await run_(strings, ...values)).affectedRows ?? 0) as never
      );
      lyricsScan.submitTitle.mockRejectedValue(new Error('connection reset'));

      await run(scanned(false), song({ metadata: { duration: 30, title: 'Solo' } }));

      await vi.waitFor(async () => {
        const { rows } = await db.query<{ metadata: Record<string, unknown> }>(
          `SELECT metadata FROM "Image" WHERE id = 7`
        );
        expect(rows[0].metadata).not.toHaveProperty('scannedTitle');
      });
    } finally {
      await db.close();
    }
  });

  it('sends nothing for a song with neither, or one the scan blocked', async () => {
    await run(scanned(false));
    pipeline.resolveScanOutcome.mockResolvedValue({ ingestion: 'Blocked', blockedFor: 'tos' });
    await run(scanned(true), song({ metadata: { title: 'Solo' } }));

    expect(lyricsScan.submitTitle).not.toHaveBeenCalled();
  });

  it('is only re-rated, never decided, when its title verdict lands', async () => {
    dbMock.dbWrite.imageAudioScan.findUnique.mockResolvedValue({
      status: 'Succeeded',
      workflowId: 'wf-audio',
      flagged: false,
      hasAudio: true,
      result: {},
    } as never);
    pipeline.loadImageForScan.mockResolvedValue(song({ ingestion: 'Pending' }));

    await applySongLyricsVerdict(7);

    expect(pipeline.resolveScanOutcome).not.toHaveBeenCalled();
    expect(pipeline.rerateSong).toHaveBeenCalledTimes(1);
    expect(pipeline.rerateSong).toHaveBeenCalledWith(7);
  });
});

describe('a song with lyrics', () => {
  it('stays Pending on a clean audio scan until its lyrics verdict arrives, and re-sends a lost lyrics scan', async () => {
    withLyrics();

    await run(scanned(false));

    expect(pipeline.resolveScanOutcome).not.toHaveBeenCalled();
    expect(settleImageScanJobQueue).not.toHaveBeenCalled();
    expect(lyricsScan.submit).toHaveBeenCalledWith(7);
  });

  it.each(['Failed', 'Expired', 'Canceled'])(
    'counts a %s lyrics scan as a retry, putting the song in Error for the capped retry lane',
    async (status) => {
      withLyrics({ status });

      await run(scanned(false));

      expect(pipeline.resolveScanOutcome).not.toHaveBeenCalled();
      expect(pipeline.markImageScanError).toHaveBeenCalledWith(
        expect.objectContaining({ imageId: 7, failureType: 'lyrics-scan-failed' })
      );
      expect(lyricsScan.submit).not.toHaveBeenCalled();
    }
  );

  it('counts a lyrics send that throws as a lyrics failure, not an audio error', async () => {
    withLyrics();
    lyricsScan.submit.mockRejectedValueOnce(new Error('orchestrator down'));

    await run(scanned(false));

    expect(pipeline.markImageScanError).toHaveBeenCalledTimes(1);
    expect(pipeline.markImageScanError).toHaveBeenCalledWith(
      expect.objectContaining({ failureType: 'lyrics-submit-failed' })
    );
    expect(pipeline.resolveScanOutcome).not.toHaveBeenCalled();
  });

  it('does not re-send a lyrics scan that is still in flight', async () => {
    withLyrics({ status: 'Pending' });

    await run(scanned(false));

    expect(pipeline.resolveScanOutcome).not.toHaveBeenCalled();
    expect(lyricsScan.submit).not.toHaveBeenCalled();
  });

  it('is Scanned at PG once the audio is clean and the lyrics verdict is clean', async () => {
    withLyrics({ status: 'Succeeded', blocked: false });

    await run(scanned(false));

    expect(pipeline.resolveScanOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ fixed: { nsfwLevel: NsfwLevel.PG } })
    );
  });

  // An nsfw lyrics verdict raises the song, never blocks it (docs/features/music.md "A song's rating").
  it('is Scanned at the level its text-scan verdict gave, never blocked by it', async () => {
    withLyrics({ status: 'Succeeded', blocked: false });
    dbMock.dbWrite.entityModeration.findUnique.mockResolvedValue({
      status: 'Succeeded',
      blocked: false,
      triggeredLabels: ['nsfw'],
    } as never);
    dbMock.dbWrite.entityModeration.findMany.mockResolvedValue([
      { entityType: 'TrackLyrics', nsfwLevel: NsfwLevel.R, result: { version: 1 } },
    ] as never);

    await run(scanned(false));

    expect(pipeline.resolveScanOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ fixed: { nsfwLevel: NsfwLevel.R } })
    );
  });

  it('is blocked when XGuard, the fallback while the text scan is off, blocked its lyrics', async () => {
    withLyrics({ status: 'Succeeded', blocked: true });

    await run(scanned(false));

    expect(pipeline.resolveScanOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        fixed: { nsfwLevel: NsfwLevel.Blocked, blockedFor: BlockedReason.TOS },
      })
    );
  });
});

describe('a lyrics verdict landing', () => {
  const audioRow = (status: string) =>
    dbMock.dbWrite.imageAudioScan.findUnique.mockResolvedValue({
      status,
      workflowId: 'wf-audio',
      flagged: false,
      hasAudio: true,
      result: {},
    } as never);

  it('decides a Pending song whose audio verdict is already stored', async () => {
    withLyrics({ status: 'Succeeded', blocked: false });
    audioRow('Succeeded');
    pipeline.loadImageForScan.mockResolvedValue(song({ ingestion: 'Pending' }));

    await applySongLyricsVerdict(7);

    expect(pipeline.resolveScanOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ workflowId: 'wf-audio', fixed: { nsfwLevel: NsfwLevel.PG } })
    );
  });

  it('counts a failed lyrics scan on a song whose audio verdict is stored', async () => {
    withLyrics({ status: 'Failed' });
    audioRow('Succeeded');
    pipeline.loadImageForScan.mockResolvedValue(song({ ingestion: 'Pending' }));

    await applySongLyricsVerdict(7);

    expect(pipeline.markImageScanError).toHaveBeenCalledWith(
      expect.objectContaining({ workflowId: 'wf-audio', failureType: 'lyrics-scan-failed' })
    );
  });

  it('leaves the decision to the audio callback while the audio scan is still out', async () => {
    withLyrics({ status: 'Succeeded', blocked: false });
    audioRow('Pending');

    await applySongLyricsVerdict(7);

    expect(pipeline.resolveScanOutcome).not.toHaveBeenCalled();
  });

  it('does not decide a song already decided, only re-rates it', async () => {
    withLyrics({ status: 'Succeeded', blocked: true });
    audioRow('Succeeded');
    pipeline.loadImageForScan.mockResolvedValue(song({ ingestion: 'Scanned' }));

    await applySongLyricsVerdict(7);

    expect(pipeline.resolveScanOutcome).not.toHaveBeenCalled();
    expect(pipeline.rerateSong).toHaveBeenCalledTimes(1);
    expect(pipeline.rerateSong).toHaveBeenCalledWith(7);
  });

  it('leaves a stored audio verdict that found no audio to the audio lane, rather than counting it again', async () => {
    withLyrics({ status: 'Succeeded' });
    dbMock.dbWrite.imageAudioScan.findUnique.mockResolvedValue({
      status: 'Succeeded',
      workflowId: 'wf-audio',
      flagged: null,
      hasAudio: null,
      result: {},
    } as never);
    pipeline.loadImageForScan.mockResolvedValue(song({ ingestion: 'Error' }));

    await applySongLyricsVerdict(7);

    expect(pipeline.markImageScanError).not.toHaveBeenCalled();
    expect(pipeline.resolveScanOutcome).not.toHaveBeenCalled();
  });
});

describe('a song whose scan did not produce a verdict', () => {
  it('goes to Error for the cron to retry, and is never written as a pass', async () => {
    await run({ ok: false, error: 'workflow expired', failureType: 'expired' });

    expect(pipeline.resolveScanOutcome).not.toHaveBeenCalled();
    expect(pipeline.markImageScanError).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowId: 'wf',
        imageId: 7,
        failureType: 'expired',
        reason: 'workflow expired',
      })
    );
    expect(pipeline.sendIngestionSignal).toHaveBeenCalledWith(
      expect.objectContaining({ imageId: 7, ingestion: 'Error' })
    );
    expect(settleImageScanJobQueue).not.toHaveBeenCalled();
  });

  it('does the same when the scan found no audio in a song that has lyrics', async () => {
    withLyrics();
    const noAudio: AudioScanParse = {
      ok: true,
      flagged: null,
      hasAudio: false,
      result: {} as never,
    };

    await run(noAudio);

    expect(pipeline.resolveScanOutcome).not.toHaveBeenCalled();
    expect(pipeline.markImageScanError).toHaveBeenCalledTimes(1);
  });

  it('goes to Error when writing the verdict fails, rather than staying Pending forever', async () => {
    pipeline.resolveScanOutcome.mockRejectedValue(new Error('db down'));

    await run(scanned(false));

    expect(pipeline.markImageScanError).toHaveBeenCalledWith(
      expect.objectContaining({ failureType: 'processing-failed', reason: 'db down' })
    );
  });

  it('keeps a stored verdict when only its side effects fail', async () => {
    pipeline.applyIngestionSideEffects.mockRejectedValue(new Error('search down'));

    await expect(run(scanned(false))).resolves.not.toThrow();
    expect(pipeline.markImageScanError).not.toHaveBeenCalled();
  });
});

describe("a clean song without lyrics, and the scan's transcript", () => {
  const transcribed = (lyrics: string, over: Partial<AudioScanParse> = {}): AudioScanParse =>
    ({ ok: true, flagged: false, hasAudio: true, result: { lyrics }, ...over } as AudioScanParse);
  const saved = { text: 'Rain on the window.\nSun on the floor.' };
  const pending = song({ ingestion: 'Pending' });

  beforeEach(() => {
    dbMock.dbWrite.trackLyrics.createMany.mockResolvedValue({ count: 1 } as never);
    dbMock.dbWrite.image.findUnique.mockResolvedValue({ url: 'song-key' } as never);
    orchestrator.align.mockResolvedValue({ data: undefined, response: { status: 204 } });
    // Read before the save, then the saved row: the song now has lyrics waiting on their scan.
    dbMock.dbWrite.trackLyrics.findUnique.mockResolvedValueOnce(null).mockResolvedValue({
      imageId: 7,
      ...saved,
      lines: saved.text.split('\n').map((text) => ({ t: null, text })),
    } as never);
  });

  it('saves the transcript as its lyrics, sends them to their scan and holds the song for it', async () => {
    await run(transcribed('Rain on the window. Sun on the floor.'), pending);

    expect(dbMock.dbWrite.trackLyrics.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining({ imageId: 7, text: saved.text, source: 'transcribed' })],
      })
    );
    expect(lyricsScan.submit).toHaveBeenCalledWith(7);
    expect(pipeline.resolveScanOutcome).not.toHaveBeenCalled();
  });

  // Transcribed lyrics are rated the same as generator lyrics, language included.
  it('sends the saved lyrics for their language level', async () => {
    await run(transcribed('Rain on the window. Sun on the floor.'), pending);

    expect(lyricsScan.submitLanguage).toHaveBeenCalledWith({ imageId: 7 });
  });

  it('sends the saved lyrics to be timed against the song', async () => {
    await run(transcribed('Rain on the window. Sun on the floor.'), pending);

    await vi.waitFor(() => expect(orchestrator.align).toHaveBeenCalledTimes(1));
    expect(orchestrator.align.mock.calls[0][0].body.lyrics).toBe(saved.text);
  });

  it.each([
    ['the scan flagged it', transcribed('Rain.', { flagged: true })],
    ['it has no audio', transcribed('Rain.', { hasAudio: false })],
    ['the transcript is blank', transcribed('  ')],
  ])('saves nothing when %s', async (_, parsed) => {
    dbMock.dbWrite.trackLyrics.findUnique.mockReset().mockResolvedValue(null);

    await run(parsed, pending);

    expect(dbMock.dbWrite.trackLyrics.createMany).not.toHaveBeenCalled();
    expect(lyricsScan.submit).not.toHaveBeenCalled();
    expect(pipeline.resolveScanOutcome).toHaveBeenCalled();
  });

  it('keeps the lyrics a song already has', async () => {
    dbMock.dbWrite.trackLyrics.findUnique.mockReset();
    withLyrics({ status: 'Succeeded' });

    await run(transcribed('Rain.'), pending);

    expect(dbMock.dbWrite.trackLyrics.createMany).not.toHaveBeenCalled();
  });

  it('aligns nothing when no transcript was saved', async () => {
    dbMock.dbWrite.trackLyrics.createMany.mockResolvedValue({ count: 0 } as never);

    await run(transcribed('Rain.'), pending);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(orchestrator.align).not.toHaveBeenCalled();
  });

  it('decides the song on its audio alone when the save fails', async () => {
    dbMock.dbWrite.trackLyrics.createMany.mockRejectedValue(new Error('db down'));
    dbMock.dbWrite.trackLyrics.findUnique.mockReset().mockResolvedValue(null);

    await run(transcribed('Rain.'), pending);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(orchestrator.align).not.toHaveBeenCalled();
    expect(lyricsScan.submit).not.toHaveBeenCalled();
    expect(lyricsScan.submitLanguage).not.toHaveBeenCalled();
    expect(pipeline.resolveScanOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ fixed: { nsfwLevel: NsfwLevel.PG } })
    );
  });

  it('takes no transcript for a song past its first decision (a rescan)', async () => {
    dbMock.dbWrite.trackLyrics.findUnique.mockReset().mockResolvedValue(null);

    await run(transcribed('Rain.'), song({ ingestion: 'Rescan' }));

    expect(dbMock.dbWrite.trackLyrics.createMany).not.toHaveBeenCalled();
    expect(pipeline.resolveScanOutcome).toHaveBeenCalled();
  });

  it('takes no transcript when its lyrics verdict decides it', async () => {
    dbMock.dbWrite.imageAudioScan.findUnique.mockResolvedValue({
      status: 'Succeeded',
      workflowId: 'wf',
      flagged: false,
      hasAudio: true,
      result: { lyrics: 'Rain.' },
    } as never);
    dbMock.dbWrite.trackLyrics.findUnique.mockReset().mockResolvedValue(null);
    pipeline.loadImageForScan.mockResolvedValue(song({ ingestion: 'Pending' }));

    await applySongLyricsVerdict(7);

    expect(dbMock.dbWrite.trackLyrics.createMany).not.toHaveBeenCalled();
  });
});
