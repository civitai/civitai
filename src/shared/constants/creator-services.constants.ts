import { constants } from '~/server/common/constants';
import type { ServiceDealStatus } from '~/shared/utils/prisma/enums';
import { formatBytes } from '~/utils/number-helpers';

const HOUR = 3_600_000;

/** A request the seller has not answered by then expires, and the hold returns to the buyer. */
export const SERVICE_DEAL_ACCEPT_WINDOW_MS = 48 * HOUR;
/** How long past the due date before the buyer may cancel without the seller's agreement. */
export const SERVICE_DEAL_LATE_CANCEL_AFTER_MS = 24 * HOUR;
/**
 * How long past the due date an undelivered deal waits before it is cancelled and refunded with no
 * one acting. A revision round counts from its request instead, since a revision keeps the due date.
 */
export const SERVICE_DEAL_OVERDUE_CANCEL_AFTER_MS = 7 * 24 * HOUR;
/** Unanswered cancellation requests are granted after this. */
export const SERVICE_DEAL_CANCELLATION_RESPONSE_MS = 48 * HOUR;
/** A delivery the buyer neither accepts nor sends back completes on its own after this. */
export const SERVICE_DEAL_AUTO_COMPLETE_MS = 72 * HOUR;
/** Labels for the codes the server writes when it closes a deal itself (event comment, closeReason). */
export const SERVICE_DEAL_CLOSE_LABELS: Record<string, string> = {
  withdrawn: 'Request withdrawn by the buyer',
  late: 'Canceled by the buyer after the due date',
  buyer_refund: 'Canceled by the buyer with a full refund',
  overdue: 'Canceled automatically: nothing delivered in time',
  cancellation_unanswered: 'Canceled automatically: the cancellation request was not answered',
  payment_refused: 'Canceled: the payment was refused',
  payment_failed: 'Canceled: the payment could not be confirmed',
  auto: 'Completed automatically: the buyer did not respond in time',
};

/** The buyer is reminded this long before an unanswered delivery completes on its own. */
export const SERVICE_DEAL_AUTO_COMPLETE_NOTICE_MS = 24 * HOUR;
/** The seller is reminded this long before the due date. */
export const SERVICE_DEAL_DUE_SOON_NOTICE_MS = 24 * HOUR;
/** After the buyer accepts a delivery, how long until they are first reminded to review it. */
export const SERVICE_DEAL_REVIEW_FIRST_NOTICE_MS = 2 * HOUR;
/** The buyer is reminded again this long before the review window closes at payout. */
export const SERVICE_DEAL_REVIEW_LAST_NOTICE_MS = 12 * HOUR;
/** How long a buyer may edit their review after leaving it. */
export const SERVICE_DEAL_REVIEW_EDIT_MS = 48 * HOUR;
/** Between completion and payout, so a buyer can report final files that are missing or broken. */
export const SERVICE_DEAL_DISPUTE_WINDOW_MS = 48 * HOUR;
/** Delivered images a buyer may attach to one review. */
export const SERVICE_DEAL_REVIEW_IMAGE_MAX = 4;

/** A declined, expired or canceled deal's files are deleted this long after it closed. */
export const SERVICE_DEAL_FILE_RETENTION_CLOSED_MS = 30 * 24 * HOUR;
/** A completed deal's files are deleted this long after its dispute window ended. */
export const SERVICE_DEAL_FILE_RETENTION_COMPLETED_MS = 90 * 24 * HOUR;

/** No deal file's retention clock starts before this, so files on deals that closed before the notice shipped get their full window from then. */
export const SERVICE_DEAL_FILE_RETENTION_EFFECTIVE_AT = new Date('2026-11-25T00:00:00Z');

const days = (ms: number) => ms / (24 * HOUR);
export const SERVICE_DEAL_FILE_RETENTION_NOTICE = `Deal files are deleted ${days(
  SERVICE_DEAL_FILE_RETENTION_CLOSED_MS
)} days after a deal is declined, expires or is canceled, and ${days(
  SERVICE_DEAL_FILE_RETENTION_COMPLETED_MS
)} days after a completed deal's dispute window ends. Download anything you want to keep.`;

/**
 * When an unconfirmed hold is looked up. Longer than the Buzz call timeout, so a write that was
 * still in flight when the request gave up has landed (or failed) by then.
 */
export const SERVICE_DEAL_HOLD_RECONCILE_AFTER_MS = 10 * 60_000;
/**
 * How long a closed deal with an unconfirmed hold keeps being looked up, so a charge that lands
 * after the deal was cancelled is still found and returned.
 */
export const SERVICE_DEAL_HOLD_RECONCILE_LOOKBACK_MS = 7 * 24 * HOUR;

export const SERVICE_DEAL_OPEN_STATUSES = [
  'Requested',
  'Accepted',
  'Delivered',
  'InRevision',
  'CancellationRequested',
  'Disputed',
] as const satisfies readonly ServiceDealStatus[];

/** Closed with the Buzz going back to the buyer. */
export const SERVICE_DEAL_REFUND_STATUSES = [
  'Declined',
  'Expired',
  'Cancelled',
] as const satisfies readonly ServiceDealStatus[];

export type ServiceDealLegName = 'hold' | 'release' | 'fee' | 'refund';

/**
 * The Buzz external id of one leg. Derived from the deal and never time-based, so a retried leg
 * presents the same id and the Buzz service's dedupe is a real second line.
 */
export const SERVICE_DEAL_TRANSACTION_PREFIX = 'creator-service-';

export const serviceDealTransactionId = (dealId: number, leg: ServiceDealLegName) =>
  `${SERVICE_DEAL_TRANSACTION_PREFIX}${dealId}-${leg}`;

/**
 * Delivery files. Previews are deliberately worth less than the product: capped in size, and the
 * buyer only ever sees a small watermarked derivative, never the seller's original.
 */
export const SERVICE_PREVIEW_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
] as const;
export const SERVICE_PREVIEW_MAX_SIDE = 512;
/** The hidden copy that is scanned. Bigger than the published preview, unmarked, and deleted after. */
export const SERVICE_PREVIEW_SCAN_SIDE = 1024;
export const SERVICE_PREVIEW_MAX_BYTES = 10 * 1024 * 1024;
/** An animated preview costs a CPU-second per few frames to mark, so it has its own, tighter, caps. */
export const SERVICE_PREVIEW_ANIMATED_MAX_BYTES = 20 * 1024 * 1024;
export const SERVICE_PREVIEW_ANIMATED_MAX_FRAMES = 60;
/**
 * Accepted only on a deal whose preview kind is Video. The orchestrator transcodes and marks it,
 * so type and size are bounded by what its blob upload takes.
 */
export const SERVICE_PREVIEW_VIDEO_MIME_TYPES = ['video/mp4', 'video/webm'] as const;
export const SERVICE_PREVIEW_VIDEO_MAX_BYTES = 64 * 1024 * 1024;
export const SERVICE_PREVIEW_VIDEO_WIDTH = 480;
export const SERVICE_PREVIEW_VIDEO_MAX_SECONDS = 15;
/** A video preview not yet transcoded this long after upload is failed rather than retried. */
export const SERVICE_PREVIEW_VIDEO_GIVE_UP_MS = 45 * 60_000;
export const isVideoPreviewMime = (mime: string | null | undefined) =>
  !!mime && (SERVICE_PREVIEW_VIDEO_MIME_TYPES as readonly string[]).includes(mime);
/** Previews a seller may upload per round, by the deal's preview kind. */
export const SERVICE_PREVIEW_MAX_FILES = {
  Image: 1,
  Video: 1,
  SampleOutputs: 12,
  None: 0,
} as const;

export const SERVICE_FINAL_MAX_FILES = 10;
/** Files a buyer may attach to one deal, across all its rounds. */
export const SERVICE_ATTACHMENT_MAX_FILES = SERVICE_FINAL_MAX_FILES;
/** Single-request upload and a 32-bit `size` column; a larger file needs multipart and a wider column. */
export const SERVICE_FINAL_MAX_BYTES = 2 * 1024 * 1024 * 1024 - 1;
/** A presigned download is only valid long enough to start it. */
export const SERVICE_FILE_DOWNLOAD_EXPIRY_SECONDS = 5 * 60;
/** A preview stuck in Processing longer than this is picked up again. */
export const SERVICE_PREVIEW_PROCESSING_STALE_MS = 10 * 60_000;
/** A preview still not Ready this long after its upload is failed, so a delivery never hangs on it. */
export const SERVICE_PREVIEW_GIVE_UP_MS = 6 * HOUR;

/** A video Final is delivered bare: the scan reads the video file itself, never one inside a .zip. */
export const SERVICE_FINAL_VIDEO_EXTENSIONS = ['mp4', 'webm'] as const;
/**
 * A video Final has the site's video length limit and goes through the same scan, but a lower size
 * cap than a post upload: completing an upload copies the whole object server-side in one request,
 * and that copy failed on a ~2 GB Final. 750 MB is the cap Finals had before the site cap was raised;
 * it was not measured against the copy, so raising it needs the copy fixed first.
 */
export const SERVICE_FINAL_VIDEO_MAX_BYTES = 750 * 1024 ** 2;
const { maxVideoDurationSeconds } = constants.mediaUpload;
const videoLength =
  maxVideoDurationSeconds % 60 === 0
    ? `${maxVideoDurationSeconds / 60} minutes`
    : `${maxVideoDurationSeconds} seconds`;
const videoSize = formatBytes(SERVICE_FINAL_VIDEO_MAX_BYTES);
export const SERVICE_FINAL_VIDEO_HELP = `Videos: .mp4 or .webm, up to ${videoLength} and ${videoSize}, uploaded as the video file itself.`;
export const SERVICE_FINAL_VIDEO_TOO_LARGE = `A video cannot be more than ${videoSize}.`;
export const SERVICE_FINAL_VIDEO_NOT_MP4_OR_WEBM = `Upload a video as .mp4 or .webm, up to ${videoLength}.`;
export const SERVICE_FINAL_VIDEO_LENGTH_UNCLEAR =
  "This video's stated length doesn't match what it contains. Export it again and upload the new file.";
export const SERVICE_FINAL_VIDEO_TOO_LONG = `Videos over ${videoLength} can't be delivered.`;
export const SERVICE_FINAL_VIDEO_IN_ZIP =
  "Video can't be delivered inside a .zip. Upload the video file directly.";
/** Why a Final rated above its deal's content level was refused. */
export const SERVICE_FINAL_OVER_LEVEL_REASON =
  "This file is rated above this deal's content level.";

/** Why a PDF was refused, as a Final, an Attachment or an entry in a .zip. */
export const SERVICE_FINAL_PDF_REFUSAL =
  "PDF files can't be delivered or attached, on their own or inside a .zip.";

/**
 * What a seller may deliver as a Final. Everything else is refused up front: a file type we cannot
 * inspect is not delivered. Archives are limited to .zip, the one format the unpack step reads;
 * the rest (rar, 7z, tar and its compressions) cannot be enumerated here, so they are refused.
 */
export const SERVICE_FINAL_EXTENSIONS = [
  'zip',
  'safetensors',
  'ckpt',
  'pt',
  'pth',
  'gguf',
  'onnx',
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'mp3',
  'wav',
  'flac',
  'ogg',
  // An inline preview of the text types must strip or refuse embedded data: images.
  'txt',
  'md',
  'json',
  'yaml',
  'yml',
  'csv',
  ...SERVICE_FINAL_VIDEO_EXTENSIONS,
] as const;
/** Why a preview rated above its deal's content level was refused. Shown to the seller and to moderators. */
export const SERVICE_PREVIEW_OVER_LEVEL_REASON =
  "This preview is rated above this deal's content level.";

/**
 * The structured reasons a party may give when leaving a deal, one list per action. A muted party
 * gives only these: their free text is dropped, and a missing code becomes `other`.
 */
export const SERVICE_DEAL_DECLINE_REASON_CODES = [
  'too_busy',
  'out_of_scope',
  'price_or_terms',
  'other',
] as const;
export const SERVICE_DEAL_CANCELLATION_REASON_CODES = [
  'not_delivered',
  'quality',
  'changed_mind',
  'buyer_unresponsive',
  'cannot_complete',
  'other',
] as const;
export const SERVICE_DEAL_DISPUTE_REASON_CODES = [
  'files_missing_or_broken',
  'not_as_previewed',
  'other',
] as const;

export type ServiceDealDeclineReasonCode = (typeof SERVICE_DEAL_DECLINE_REASON_CODES)[number];
export type ServiceDealCancellationReasonCode =
  (typeof SERVICE_DEAL_CANCELLATION_REASON_CODES)[number];
export type ServiceDealDisputeReasonCode = (typeof SERVICE_DEAL_DISPUTE_REASON_CODES)[number];
export type ServiceDealReasonCode =
  | ServiceDealDeclineReasonCode
  | ServiceDealCancellationReasonCode
  | ServiceDealDisputeReasonCode;

/**
 * What a zip Final may hold. Every limit is checked against the bytes actually read, never only
 * against the sizes the archive declares about itself.
 */
export const SERVICE_ZIP_MAX_ENTRIES = 500;
export const SERVICE_ZIP_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
export const SERVICE_ZIP_MAX_ENTRY_BYTES = 100 * 1024 * 1024;
export const SERVICE_ZIP_MAX_IMAGE_BYTES = 25 * 1024 * 1024;
export const SERVICE_ZIP_MAX_RATIO = 100;
/** Entries are inflated one at a time; a ratio is only meaningful above this many bytes. */
export const SERVICE_ZIP_RATIO_FLOOR_BYTES = 1024 * 1024;
/** Image extensions inside a final. Anything else is judged by content, not by its name. */
export const SERVICE_ZIP_IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif'] as const;
/** Weights files. Refused inside a zip (deliver each as its own Final); a top-level one must be that format. */
export const SERVICE_ZIP_MODEL_EXTENSIONS = [
  'safetensors',
  'ckpt',
  'pt',
  'pth',
  'gguf',
  'bin',
  'onnx',
] as const;
export const SERVICE_ZIP_ARCHIVE_EXTENSIONS = [
  'zip',
  'rar',
  '7z',
  'tar',
  'gz',
  'tgz',
  'bz2',
  'xz',
  'zst',
  'lz',
  'lzma',
  'cab',
  'iso',
  'jar',
] as const;
export const SERVICE_ZIP_VIDEO_EXTENSIONS = [
  'mp4',
  'mov',
  'webm',
  'mkv',
  'avi',
  'm4v',
  'wmv',
  'flv',
  'mpg',
  'mpeg',
  'ogv',
  '3gp',
] as const;
/** A file being unpacked that has not finished in this long is taken up again by the next run. */
export const SERVICE_UNPACK_STALE_MS = 60 * 60_000;
/** After a failure that is not the file's fault, the file is tried again this long later; others go first. */
export const SERVICE_UNPACK_RETRY_MS = 5 * 60_000;
/** An image still Pending this long after its row was created is failed, so a round never hangs. */
export const SERVICE_FINAL_SCAN_GIVE_UP_MS = 6 * HOUR;
/** A Final's malware scan is submitted at most this many times before the Final is failed. */
export const SERVICE_FINAL_SCAN_MAX_ATTEMPTS = 5;
/** A malware scan that could not run is submitted again no sooner than this. */
export const SERVICE_FINAL_SCAN_RETRY_MS = 10 * 60_000;
/** A malware scan workflow with no verdict this long after submission is abandoned and resubmitted. */
export const SERVICE_FINAL_SCAN_STALE_MS = 2 * HOUR;

/**
 * Why the system sent a deal to the moderators rather than paying it out. Moderation detail about
 * the other party or the files, so the parties never see it (see `dealVisibleReason`).
 */
export const SERVICE_DEAL_HOLD_REASONS = {
  sellerUnavailable: 'seller_unavailable',
  finalScanFailed: 'final_scan_failed',
  /** A current-round final passed, but an image scanned in it is gone. */
  finalImageGone: 'final_image_gone',
  finalAboveRating: 'final_above_rating',
} as const;

/**
 * The highest rating a service may carry and still be safe for work (PG-13). A service at or below it
 * is open to everyone everywhere; one above it is mature, and only requested where mature content is
 * served, by a buyer whose own browsing level includes it.
 */
export const SERVICE_SFW_MAX_NSFW_LEVEL = 2;
export const isMatureServiceLevel = (maxNsfwLevel: number) =>
  maxNsfwLevel > SERVICE_SFW_MAX_NSFW_LEVEL;

/**
 * Whether a buyer may request a service rated `maxNsfwLevel`: always for a SFW one; for a mature one
 * only where the domain serves that level and the buyer has opted into it. `requestServiceDeal`
 * repeats this rule in its INSERT.
 */
export const serviceRequestAllowed = ({
  maxNsfwLevel,
  servableLevels,
  consentLevels,
}: {
  maxNsfwLevel: number;
  servableLevels: number;
  consentLevels: number;
}) =>
  !isMatureServiceLevel(maxNsfwLevel) ||
  ((maxNsfwLevel & servableLevels) !== 0 && (maxNsfwLevel & consentLevels) !== 0);
