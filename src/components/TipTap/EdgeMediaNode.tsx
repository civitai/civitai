import type { ReactNodeViewProps } from '@tiptap/react';
import { NodeViewWrapper, ReactNodeViewRenderer } from '@tiptap/react';
import type { MediaType } from '~/shared/utils/prisma/enums';
import { Plugin, PluginKey } from '@tiptap/pm/state';

import { constants } from '~/server/common/constants';
import { useEffect, useRef } from 'react';
import { getDataFromFile, useCFImageUpload } from '~/hooks/useCFImageUpload';
import { useS3Upload } from '~/hooks/useS3Upload';
import { UploadType } from '~/server/common/enums';
import { fetchBlobAsFile } from '~/utils/file-utils';
import { formatByteLimit } from '~/utils/number-helpers';
import { Loader } from '@mantine/core';
import { hideNotification, showNotification } from '@mantine/notifications';
import { MEDIA_TYPE } from '~/shared/constants/mime-types';
import { useEdgeUrl } from '~/client-utils/cf-images-utils';
import { EdgeMediaNode } from '~/shared/tiptap/edge-media.node';
import { getRichTextMaxFileSize } from '~/components/RichTextEditor/rich-text-media-limits';
import { parseImageAlign, parseImageWidth } from '~/shared/tiptap/image-width';
import { showErrorNotification, showWarningNotification } from '~/utils/notifications';
import {
  ResizableImageFrame,
  resizeAndKeepSelected,
} from '~/components/RichTextEditor/ResizableImageFrame';

type NodeOptions = {
  accepts: MediaType[];
  inline?: boolean;
  /** Drag handles on a selected image; only editors that show the image placement menu. */
  resizable?: boolean;
};

interface SetMediaOptions {
  url: string;
  type: MediaType;
  filename?: string;
  size?: string | null;
  align?: string | null;
}

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    media: {
      addMedia: (file: File) => ReturnType;
    };
  }
}

export const EdgeMediaEditNode = EdgeMediaNode.extend<NodeOptions>({
  draggable: true,

  inline() {
    return this.options.inline ?? false;
  },

  group() {
    return this.options.inline ? 'inline' : 'block';
  },

  addOptions() {
    return {
      ...this.parent?.(),
      inline: false,
      resizable: false,
      accepts: ['image'],
    };
  },
  addNodeView() {
    return ReactNodeViewRenderer(EdgeMediaEditComponent);
  },
  addCommands() {
    return {
      addMedia:
        (file) =>
        ({ commands }) => {
          const type = MEDIA_TYPE[file.type];

          // Validate media type
          if (!this.options.accepts.includes(type)) {
            showWarningNotification({
              message: `Unsupported file type. Supported types: ${this.options.accepts.join(', ')}`,
            });
            return true;
          }

          // Validate file size
          const maxFileSize = getRichTextMaxFileSize(type);
          if (file.size > maxFileSize) {
            showWarningNotification({
              message: `File is too big. Max file size is ${formatByteLimit(maxFileSize)}`,
            });
            return true;
          }

          return commands.insertContent({
            type: this.name,
            attrs: {
              url: URL.createObjectURL(file),
              type,
              filename: file.name,
            },
          });
        },
    };
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('mediaUpload'),
        props: {
          handlePaste: (view, event) => {
            const items = event.clipboardData?.items;
            if (!items) return false;

            let handled = false;
            for (const item of items) {
              if (!(constants.richTextEditor.accept as string[]).includes(item.type)) continue;

              const file = item.getAsFile();
              if (file) {
                this.editor.commands.addMedia(file);
                handled = true;
              }
            }

            return handled;
          },
          handleDrop: (view, event) => {
            const files = event.dataTransfer?.files;
            if (!files) return false;

            for (const file of files) {
              this.editor.commands.addMedia(file);
            }
            return true;
          },
        },
      }),
    ];
  },
});

const getUploadNotificationId = (url: string) => `upload-media-${url}`;

function EdgeMediaEditComponent({
  node,
  ref,
  selected,
  editor,
  extension,
  getPos,
  updateAttributes,
}: ReactNodeViewProps<HTMLDivElement>) {
  const { url, type, filename, size, align } = node.attrs as SetMediaOptions;
  const { uploadToCF } = useCFImageUpload();
  // Videos go up in parts, as post media does: they may be up to the general video limit.
  const { uploadToS3 } = useS3Upload({ endpoint: '/api/v1/image-upload/multipart' });
  const uploadMedia = async (file: File) => {
    if (type !== 'video') return (await uploadToCF(file)).id;
    // Same duration and dimension checks the single-part upload applies.
    if (!(await getDataFromFile(file))) throw new Error('Failed to process file before upload');
    const { key, url: uploaded } = await uploadToS3(file, UploadType.Image);
    if (!uploaded) throw new Error('Failed to upload video');
    return key;
  };
  const isObjectUrl = url?.startsWith('blob');
  const uploadingRef = useRef(false);

  useEffect(() => {
    if (isObjectUrl && !uploadingRef.current) {
      uploadingRef.current = true;
      const notificationId = getUploadNotificationId(url);
      showNotification({
        id: notificationId,
        loading: true,
        withCloseButton: false,
        autoClose: false,
        message: `Uploading ${type}...`,
      });
      const handleUploadError = () => {
        hideNotification(notificationId);
        URL.revokeObjectURL(url);
        updateAttributes({ url: '' });
        showErrorNotification({
          title: `Upload Failed`,
          error: new Error(`Failed to upload ${type}. Please try again`),
        });
      };

      fetchBlobAsFile(url, filename)
        .then((file) => {
          if (!file) return handleUploadError();
          uploadMedia(file)
            .then((id) => {
              URL.revokeObjectURL(url);
              updateAttributes({ url: id, type, filename });
              hideNotification(notificationId);
            })
            .catch(handleUploadError);
        })
        .catch(handleUploadError);
    }
  }, [url, isObjectUrl]);

  if (!url) return null;

  return (
    <NodeViewWrapper>
      <div ref={ref as any} data-drag-handle>
        {isObjectUrl ? (
          <Loader type="dots" />
        ) : type === 'image' ? (
          <ResizableImageFrame
            size={parseImageWidth(size)}
            align={parseImageAlign(align)}
            selected={selected && !!extension.options.resizable}
            onResize={(next) => resizeAndKeepSelected({ editor, getPos, updateAttributes }, next)}
          >
            <EdgeMediaComponent url={url} type={type} filename={filename} />
          </ResizableImageFrame>
        ) : (
          <EdgeMediaComponent url={url} type={type} filename={filename} />
        )}
      </div>
    </NodeViewWrapper>
  );
}

export const EdgeMediaLayoutNode = EdgeMediaNode.extend({
  addNodeView() {
    return ReactNodeViewRenderer(EdgeMediaLayoutComponent);
  },
});

export function EdgeMediaLayoutComponent({ node }: ReactNodeViewProps<HTMLDivElement>) {
  const { url, type, filename } = node.attrs as SetMediaOptions;
  const { url: src } = useEdgeUrl(url, { original: true });
  if (!url) return null;
  return (
    <NodeViewWrapper>
      {type === 'image' ? (
        // eslint-disable-next-line jsx-a11y/alt-text, @next/next/no-img-element
        <img src={src} alt={filename} />
      ) : type === 'video' ? (
        <video playsInline disablePictureInPicture controls preload="metadata">
          <source src={src?.replace('.mp4', '.webm')} type="video/webm" />
          <source src={src} type="video/mp4" />
        </video>
      ) : null}
    </NodeViewWrapper>
  );
}

export function EdgeMediaComponent({
  url,
  type,
  filename,
  size,
  align,
  loop,
}: SetMediaOptions & { loop?: boolean }) {
  const { url: src } = useEdgeUrl(url, { original: true });
  return type === 'image' ? (
    // eslint-disable-next-line jsx-a11y/alt-text, @next/next/no-img-element
    <img
      src={src}
      alt={filename}
      data-width={parseImageWidth(size) ?? undefined}
      data-align={parseImageAlign(align) ?? undefined}
    />
  ) : type === 'video' ? (
    <video playsInline disablePictureInPicture controls loop={loop} preload="metadata">
      <source src={src?.replace('.mp4', '.webm')} type="video/webm" />
      <source src={src} type="video/mp4" />
    </video>
  ) : null;
}
