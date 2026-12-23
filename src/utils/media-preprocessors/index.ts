import { MEDIA_TYPE } from '~/shared/constants/mime-types';
import type { AudioMetadata } from '~/server/schema/media.schema';
import { preprocessImage } from '~/utils/media-preprocessors/image.preprocessor';
import { preprocessVideo } from '~/utils/media-preprocessors/video.preprocessor';

export { auditImageMeta } from './image.preprocessor';
export { getVideoData } from './video.preprocessor';

type SharedProps = { name: string; mimeType: string };
type ProcessedImage = { type: 'image' } & AsyncReturnType<typeof preprocessImage>;
type ProcessedVideo = { type: 'video' } & AsyncReturnType<typeof preprocessVideo>;
/** A song's placeholder in the post editor: songs are added by the server, never prepared here. */
type ProcessedAudio = {
  type: 'audio';
  objectUrl: string;
  metadata: AudioMetadata;
  meta: undefined;
};

export type PreprocessFileReturnType = SharedProps &
  (ProcessedImage | ProcessedVideo | ProcessedAudio);

export type PreprocessFileOptions = {
  allowAnimatedWebP?: boolean;
};

/** The mime type a file is uploaded as: an untyped download is read as an mp4. */
export const uploadMimeType = (file: File) =>
  file.type === 'application/octet-stream' ? 'video/mp4' : file.type;

export async function preprocessFile(
  file: File,
  options?: PreprocessFileOptions
): Promise<PreprocessFileReturnType> {
  const fileType = uploadMimeType(file);
  const mediaType = MEDIA_TYPE[fileType];
  // Songs are added by `post.addSong`, never as a file.
  if (mediaType === 'audio') throw new Error('Audio uploads are not supported yet.');
  const data = {
    name: file.name,
    mimeType: fileType,
  };

  switch (mediaType) {
    case 'image':
      const imageData = await preprocessImage(file, options);
      return { type: mediaType, ...data, ...imageData };
    case 'video':
      const videoData = await preprocessVideo(file);
      return { type: mediaType, ...data, ...videoData };
    default:
      throw new Error(`Unhandled file type: ${file.name.split('.').pop() as string}`);
  }
}
