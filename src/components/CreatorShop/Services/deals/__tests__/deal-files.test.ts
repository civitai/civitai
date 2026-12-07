import { constants } from '~/server/common/constants';
import {
  SERVICE_FINAL_VIDEO_MAX_BYTES,
  SERVICE_FINAL_VIDEO_NOT_MP4_OR_WEBM,
  SERVICE_FINAL_VIDEO_TOO_LARGE,
} from '~/shared/constants/creator-services.constants';
import { describe, expect, it } from 'vitest';
import {
  acceptDeliveryBlocked,
  attachmentSlotsLeft,
  attachmentStatus,
  canAttachInStatus,
  buyerFinalsState,
  type DealFileFacts,
  filesByRound,
  finalsCopy,
  buyerRoundFinalsState,
  deliverWait,
  filesPollMs,
  sellerFileStatus,
  previewAccept,
  sortPicked,
  uploadRefusal,
  uploadSlotsLeft,
} from '~/components/CreatorShop/Services/deals/deal-files';

const MB = 1024 * 1024;
let nextId = 1;
const file = (over: Partial<DealFileFacts>): DealFileFacts => ({
  id: nextId++,
  round: 0,
  kind: 'Final',
  status: 'Ready',
  scanStatus: 'Pending',
  canDownload: false,
  ...over,
});

describe('upload checks before sending', () => {
  it('takes only image previews, with the animated allowance for GIF and WebP', () => {
    expect(uploadRefusal('Preview', { name: 'a.mp4', type: 'video/mp4', size: MB })).toMatch(
      /JPEG, PNG, WebP or GIF/
    );
    expect(
      uploadRefusal('Preview', { name: 'a.gif', type: 'image/gif', size: 15 * MB })
    ).toBeNull();
    expect(uploadRefusal('Preview', { name: 'a.png', type: 'image/png', size: 15 * MB })).toMatch(
      /too large \(max 10 MB\)/
    );
    expect(uploadRefusal('Preview', { name: 'a.webp', type: 'image/webp', size: 21 * MB })).toMatch(
      /max 20 MB/
    );
  });

  it('offers and keeps a video preview only on a deal that takes one', () => {
    expect(previewAccept('Video')).toContain('video/mp4');
    expect(previewAccept('Image')).not.toContain('video/');
    const clip = { name: 'a.mp4', type: 'video/mp4', size: MB };
    expect(sortPicked('Preview', [clip], 1, 'Video').send).toEqual([clip]);
    expect(sortPicked('Preview', [clip], 1, 'Image').refused).toHaveLength(1);
  });

  it('takes an MP4 or WebM preview only where the deal takes a video preview, under 64 MB', () => {
    const clip = { name: 'a.mp4', type: 'video/mp4', size: 30 * MB };
    expect(uploadRefusal('Preview', clip, 'Video')).toBeNull();
    expect(uploadRefusal('Preview', { ...clip, type: 'video/webm' }, 'Video')).toBeNull();
    expect(uploadRefusal('Preview', clip, 'Image')).toMatch(/JPEG, PNG, WebP or GIF/);
    expect(uploadRefusal('Preview', { ...clip, size: 65 * MB }, 'Video')).toMatch(/max 64 MB/);
    expect(uploadRefusal('Preview', { ...clip, type: 'video/quicktime' }, 'Video')).toMatch(
      /MP4 or WebM/
    );
  });

  it('takes finals by extension, refuses video and unknown types, and caps the size', () => {
    expect(uploadRefusal('Final', { name: 'lora.safetensors', type: '', size: MB })).toBeNull();
    expect(
      uploadRefusal('Final', { name: 'Pack.ZIP', type: 'application/zip', size: MB })
    ).toBeNull();
    expect(uploadRefusal('Final', { name: 'clip.mp4', type: 'video/mp4', size: MB })).toBeNull();
    expect(uploadRefusal('Final', { name: 'clip.webm', type: 'video/webm', size: MB })).toBeNull();
    const videoMax = SERVICE_FINAL_VIDEO_MAX_BYTES;
    expect(
      uploadRefusal('Final', { name: 'clip.mp4', type: 'video/mp4', size: videoMax })
    ).toBeNull();
    expect(
      uploadRefusal('Final', { name: 'clip.mp4', type: 'video/mp4', size: videoMax + 1 })
    ).toBe(SERVICE_FINAL_VIDEO_TOO_LARGE);
    // A 751 MiB video is too large to deliver but still fits a post upload (civitai/civitai#11926).
    const overFinalCap = 751 * MB;
    expect(
      uploadRefusal('Final', { name: 'clip.mp4', type: 'video/mp4', size: overFinalCap })
    ).toBe(SERVICE_FINAL_VIDEO_TOO_LARGE);
    expect(overFinalCap).toBeLessThanOrEqual(constants.mediaUpload.maxVideoFileSize);
    expect(uploadRefusal('Final', { name: 'README', type: '', size: 10 })).toMatch(/\(none\)/);
    // Not "use a .zip": a PDF inside one is refused too (civitai/civitai#10571).
    expect(
      uploadRefusal('Final', { name: 'Brief.PDF', type: 'application/pdf', size: MB })
    ).toMatch(/PDF files can't be delivered/);
    expect(
      uploadRefusal('Final', { name: 'big.zip', type: 'application/zip', size: 2 * 1024 * MB })
    ).toMatch(/too large/);
  });

  it('sets refused picks aside before counting slots, so a bad pick never takes a good one', () => {
    const picked = [
      { name: 'a.exe', type: 'application/octet-stream', size: 1 },
      { name: 'b.zip', type: 'application/zip', size: 1 },
      { name: 'c.zip', type: 'application/zip', size: 1 },
    ];
    const sorted = sortPicked('Final', picked, 1);
    expect(sorted.send.map((f) => f.name)).toEqual(['b.zip']);
    expect(sorted.refused.map((f) => f.name)).toEqual(['a.exe']);
    expect(sorted.overflow).toBe(1);
  });

  it('counts slots per kind in the round in progress only', () => {
    const files = [file({ kind: 'Preview', round: 0 }), file({ kind: 'Preview', round: 1 })];
    expect(uploadSlotsLeft('Preview', 'Image', files, 1)).toBe(0);
    expect(uploadSlotsLeft('Preview', 'SampleOutputs', files, 1)).toBe(11);
    expect(uploadSlotsLeft('Preview', 'None', [], 0)).toBe(0);
    expect(uploadSlotsLeft('Final', 'Image', files, 1)).toBe(10);
  });
});

describe('preview processing', () => {
  it('polls fast while a preview is prepared, slowly only while a delivered final is checked', () => {
    const delivered = { status: 'Delivered' as const, revisionsUsed: 1 };
    const pending = file({ kind: 'Final', round: 1, status: 'Ready', scanStatus: 'Pending' });
    expect(filesPollMs([file({ kind: 'Preview', status: 'Processing' })], delivered)).toBe(10_000);
    expect(filesPollMs([pending], delivered)).toBe(30_000);
    // A pending check changes nothing on the page outside the delivered round.
    expect(filesPollMs([pending], { status: 'Accepted', revisionsUsed: 1 })).toBe(false);
    expect(filesPollMs([pending], { status: 'Completed', revisionsUsed: 1 })).toBe(false);
    expect(filesPollMs([{ ...pending, round: 0 }], delivered)).toBe(false);
    // An abandoned upload never polls.
    expect(filesPollMs([file({ kind: 'Preview', status: 'Uploading' })], delivered)).toBe(false);
    expect(filesPollMs([{ ...pending, status: 'Uploading' }], delivered)).toBe(false);
    expect(filesPollMs([{ ...pending, scanStatus: 'Passed' }], delivered)).toBe(false);
  });

  it('tells the seller a preview is being prepared and a final is being checked, never cleared early', () => {
    expect(sellerFileStatus(file({ kind: 'Preview', status: 'Processing' })).label).toBe(
      'Preparing preview'
    );
    expect(sellerFileStatus(file({ kind: 'Final', scanStatus: 'Pending' })).label).toBe(
      'Being checked'
    );
    expect(sellerFileStatus(file({ kind: 'Final', scanStatus: 'Passed' })).label).toBe('Cleared');
    expect(sellerFileStatus(file({ kind: 'Final', scanStatus: 'Failed' })).label).toBe(
      'Failed check'
    );
  });

  it('lists rounds newest first', () => {
    const rounds = filesByRound([file({ round: 0 }), file({ round: 1 }), file({ round: 0 })]);
    expect(rounds.map((r) => [r.round, r.files.length])).toEqual([
      [1, 1],
      [0, 2],
    ]);
  });
});

// Decision (Creator Services P3, briony 2026-10-15): while a final's check is still pending, never
// say the files are ready to download, and show Accept delivery disabled with the reason rather
// than hide it. The server refuses completion until every final in the round has passed (the
// finals gate on acceptServiceDealDelivery and auto-complete); this is the explanation, not the
// guard.
describe('the buyer and the final files', () => {
  it('says "ready to download" only when the server lets every file download', () => {
    expect(
      buyerFinalsState([file({ canDownload: true, scanStatus: 'Passed' })], { owned: true })
    ).toBe('available');
    const pending = buyerFinalsState([file({ scanStatus: 'Pending' })], { owned: true });
    expect(pending).toBe('checkingOwned');
    expect(finalsCopy[pending!]).not.toMatch(/ready to download/i);
    expect(
      buyerFinalsState(
        [file({ canDownload: true, scanStatus: 'Passed' }), file({ scanStatus: 'Pending' })],
        { owned: true }
      )
    ).toBe('checkingOwned');
  });

  it('does not say "being checked" of an owned file only another domain serves', () => {
    const offDomain = file({ scanStatus: 'Passed', downloadOffDomain: true });
    expect(buyerFinalsState([offDomain], { owned: true })).toBe('available');
    expect(buyerFinalsState([file({ scanStatus: 'Passed' })], { owned: true })).toBe(
      'checkingOwned'
    );
  });

  it('before accepting: checking while any file is unchecked, sealed once all have passed', () => {
    expect(buyerFinalsState([file({ scanStatus: 'Pending' })], { owned: false })).toBe('checking');
    expect(buyerFinalsState([file({ scanStatus: 'Passed' })], { owned: false })).toBe('sealed');
    expect(buyerFinalsState([file({ scanStatus: 'Failed' })], { owned: false })).toBe('failed');
    expect(buyerFinalsState([], { owned: false })).toBeNull();
    for (const state of ['checking', 'checkingOwned', 'sealed', 'failed'] as const)
      expect(finalsCopy[state]).not.toMatch(/ready to download/i);
  });

  it('disables Accept delivery while a final in the delivered round is unchecked', () => {
    const delivered = { status: 'Delivered' as const, revisionsUsed: 1 };
    const blocked = (files?: DealFileFacts[], failed = false) =>
      acceptDeliveryBlocked(delivered, { files, failed });
    expect(blocked([file({ round: 1, scanStatus: 'Pending' })])).toMatch(/still being checked/);
    expect(
      blocked([
        file({ round: 1, scanStatus: 'Passed' }),
        // A sent-back round's file does not hold up this one.
        file({ round: 0, scanStatus: 'Pending' }),
      ])
    ).toBeNull();
    expect(
      acceptDeliveryBlocked(
        { status: 'Completed', revisionsUsed: 1 },
        { files: [file({ round: 1, scanStatus: 'Pending' })], failed: false }
      )
    ).toBeNull();
    // Still loading: not one click from an unchecked delivery.
    expect(blocked(undefined)).toMatch(/Loading/);
    // Unreadable: left to the server rather than locked with no way forward.
    expect(blocked(undefined, true)).toBeNull();
    // A failed refresh keeps the files it last read, and they still block.
    expect(blocked([file({ round: 1, scanStatus: 'Pending' })], true)).toMatch(
      /still being checked/
    );
  });

  it('promises an unlock only on the delivered round of a deal that can still be accepted or is owned', () => {
    const pending = [file({ round: 1, scanStatus: 'Passed' })];
    const at = (
      status: 'Delivered' | 'Completed' | 'Disputed' | 'CancellationRequested' | 'Cancelled',
      completedAt: Date | null = null
    ) => ({ status, revisionsUsed: 1, completedAt });
    expect(buyerRoundFinalsState(at('Delivered'), 1, pending)).toBe('sealed');
    expect(buyerRoundFinalsState(at('Delivered'), 0, pending)).toBeNull();
    for (const status of ['CancellationRequested', 'Cancelled', 'Disputed'] as const)
      expect(buyerRoundFinalsState(at(status), 1, pending)).toBeNull();
    expect(buyerRoundFinalsState(at('Disputed', new Date()), 1, pending)).toBe('checkingOwned');
    expect(buyerRoundFinalsState(at('Completed', new Date()), 1, pending)).toBe('checkingOwned');
  });
});

describe('deliverWait', () => {
  it('waits on a final still being scanned, then a preview still being built', () => {
    expect(deliverWait([file({ scanStatus: 'Pending' })], 0)).toBe('Checking files…');
    expect(deliverWait([file({ kind: 'Preview', status: 'Processing' })], 0)).toBe(
      'Building preview…'
    );
    expect(
      deliverWait(
        [file({ kind: 'Preview', status: 'Processing' }), file({ scanStatus: 'Pending' })],
        0
      )
    ).toBe('Checking files…');
  });

  it('lets Deliver through once files are cleared, failed, or from an earlier round', () => {
    expect(deliverWait([file({ scanStatus: 'Passed' }), file({ kind: 'Preview' })], 0)).toBeNull();
    expect(deliverWait([file({ scanStatus: 'Failed' })], 0)).toBeNull();
    expect(deliverWait([file({ status: 'Failed', scanStatus: 'Pending' })], 0)).toBeNull();
    expect(deliverWait([file({ round: 0, scanStatus: 'Pending' })], 1)).toBeNull();
    expect(deliverWait([], 0)).toBeNull();
  });
});

describe('buyer attachments', () => {
  it('can be attached from the request until the seller delivers', () => {
    expect(canAttachInStatus('Requested')).toBe(true);
    expect(canAttachInStatus('Accepted')).toBe(true);
    expect(canAttachInStatus('InRevision')).toBe(true);
    for (const status of ['Delivered', 'Completed', 'Disputed', 'Cancelled'] as const)
      expect(canAttachInStatus(status)).toBe(false);
  });

  it('tells the buyer a rejected file was not accepted', () => {
    const attachment = (over: Partial<DealFileFacts>) => file({ kind: 'Attachment', ...over });
    expect(attachmentStatus(attachment({ scanStatus: 'Failed' })).label).toBe('Not accepted');
    expect(attachmentStatus(attachment({ status: 'Failed' })).label).toBe('Not accepted');
    expect(attachmentStatus(attachment({ scanStatus: 'Pending' })).label).toBe('Being checked');
    expect(attachmentStatus(attachment({ scanStatus: 'Passed' })).label).toBe('Shared');
  });

  it('polls while one is being checked, whatever the deal status', () => {
    const checking = file({ kind: 'Attachment', round: 0, scanStatus: 'Pending' });
    expect(filesPollMs([checking], { status: 'Requested', revisionsUsed: 0 })).toBe(30_000);
    expect(
      filesPollMs([{ ...checking, scanStatus: 'Passed' }], {
        status: 'Requested',
        revisionsUsed: 0,
      })
    ).toBe(false);
  });

  it('counts the limit across rounds, and attachments take no delivery slot', () => {
    const attachments = [0, 1, 2].map((round) => file({ kind: 'Attachment', round }));
    expect(attachmentSlotsLeft(attachments)).toBe(attachmentSlotsLeft([]) - 3);
    expect(uploadSlotsLeft('Final', 'None', attachments, 0)).toBe(
      uploadSlotsLeft('Final', 'None', [], 0)
    );
  });

  it('refuses the same file types as a Final, worded for attaching', () => {
    expect(uploadRefusal('Attachment', { name: 'a.mp4', type: 'video/mp4', size: MB })).toMatch(
      /can't be attached/
    );
    expect(
      uploadRefusal('Attachment', { name: 'set.zip', type: 'application/zip', size: MB })
    ).toBeNull();
    expect(
      uploadRefusal('Attachment', { name: 'brief.pdf', type: 'application/pdf', size: MB })
    ).toMatch(/PDF files can't be delivered or attached/);
  });
});

describe('video copy', () => {
  const MB2 = 1024 * 1024;
  it.each([
    ['clip.mov', 'video/quicktime'],
    ['clip.mkv', 'video/x-matroska'],
    ['clip.avi', 'video/x-msvideo'],
    ['clip.bin', 'video/mp4'],
  ])('never tells a seller to zip a video (%s)', (name, type) => {
    const refusal = uploadRefusal('Final', { name, type, size: MB2 });
    expect(refusal).toBe(SERVICE_FINAL_VIDEO_NOT_MP4_OR_WEBM);
    expect(refusal).not.toMatch(/zip/i);
  });

  it.each([
    ['clip.mp4', 'video/mp4'],
    ['clip.mov', 'video/quicktime'],
  ])('refuses a video attachment (%s) without suggesting a zip', (name, type) => {
    const refusal = uploadRefusal('Attachment', { name, type, size: MB2 });
    expect(refusal).toBe("Videos can't be attached.");
  });
});
