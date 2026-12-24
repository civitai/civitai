import { useEffect } from 'react';
import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import { isOrchestratorUrl } from '~/server/common/constants';
import type { GeneratedOutputRef } from '~/server/schema/post.schema';
import type { SongDetails } from '~/shared/form-graph/generation/audio/song-metadata';
import { fetchBlobAsFile, MEDIA_IDLE_TIMEOUT_MS } from '~/utils/file-utils';
import {
  fetchMediaFiles,
  ORCHESTRATOR_MEDIA_FETCH_ERROR_TYPE,
  reportFetchFailure,
} from '~/utils/fetch-media-files';
import { isDefined } from '~/utils/type-guards';

type DataProps = {
  url: string;
  meta?: Record<string, unknown>;
  /** The generation this output came from — lets the server verify its provenance. */
  generationWorkflowId?: string;
  generatedOutput?: GeneratedOutputRef;
  /** A song is posted as audio even when its blob is a video (an ACE song with a cover). */
  mediaType?: 'audio';
  audioMetadata?: SongDetails;
};

export const useOrchestratorUrlStore = create<{
  data: Record<string, DataProps[]>;
  setData: (key: string, data: DataProps[]) => void;
  getData: (key: string) => DataProps[];
}>()(
  immer((set, get) => ({
    data: {},
    setData: (key, data) =>
      set((state) => {
        state.data[key] = data;
      }),
    getData: (key) => {
      const data = get().data[key];
      set((state) => {
        delete state.data[key];
      });
      return data;
    },
  }))
);

export { ORCHESTRATOR_MEDIA_FETCH_ERROR_TYPE };

let mountedReceivers = 0;
/** Returns the unregister. Exported for tests; components use the hook. */
export function registerGeneratorMediaReceiver() {
  mountedReceivers += 1;
  return () => {
    mountedReceivers -= 1;
  };
}
/** Held by a mounted post dropzone: what reads generator media handed to a page by its `src`. */
export function useGeneratorMediaReceiver() {
  useEffect(registerGeneratorMediaReceiver, []);
}
export const hasGeneratorMediaReceiver = () => mountedReceivers > 0;

function fileNameOf(url: string) {
  // Last path segment without query or fragment, cut to one extension.
  const name = url
    .substring(url.lastIndexOf('/') + 1)
    .split('?')[0]
    .split('#')[0];
  return name.match(/^([^.]+\.[a-zA-Z0-9]{2,5})/)?.[1] ?? name;
}

/** A generated output's bytes as a file named after its url. */
function generatedMediaFile(url: string, blob: Blob) {
  return new File([blob], fileNameOf(url), { type: blob.type });
}

/** A generated song, which `post.addSong` copies from its output instead of taking a file. */
export function isGeneratedSong<
  T extends { mediaType?: 'audio'; generatedOutput?: GeneratedOutputRef }
>(item: T): item is T & { generatedOutput: GeneratedOutputRef } {
  return item.mediaType === 'audio' && !!item.generatedOutput;
}

/** Each item with its place in the pick, generated songs apart from everything else. */
export function splitGeneratedSongs<
  T extends { mediaType?: 'audio'; generatedOutput?: GeneratedOutputRef }
>(items: T[]) {
  const placed = items.map((item, position) => ({ ...item, position }));
  return {
    songs: placed.filter(isGeneratedSong),
    media: placed.filter((item) => !isGeneratedSong(item)),
  };
}

export const orchestratorMediaTransmitter = {
  setUrls: useOrchestratorUrlStore.getState().setData,
  /**
   * Songs come back as handed over, for `post.addSong` to copy; everything else is fetched as a
   * file. One failed fetch drops only that item; `failedCount` lets the caller say so.
   */
  getFiles: async (key: string) => {
    const { songs, media } = splitGeneratedSongs(
      useOrchestratorUrlStore.getState().getData(key) ?? []
    );
    const { files, failedCount } = await fetchMediaFiles(media, {
      getUrl: (item) => item.url,
      toFile: ({ url, meta, generationWorkflowId, generatedOutput, position }, blob) => ({
        file: generatedMediaFile(url, blob),
        meta,
        generationWorkflowId,
        generatedOutput,
        position,
      }),
    });
    return { files, failedCount, songs };
  },
};

export const useExternalMetaStore = create<{
  url: string | undefined;
  setUrl: (url: string | undefined) => void;
  getUrl: () => string | undefined;
}>((set, get) => ({
  url: undefined,
  setUrl: (url) => set({ url }),
  getUrl: () => {
    const url = get().url;
    set({ url: undefined });
    return url;
  },
}));

function MediaDropzoneData() {
  const dictionary: Record<string, Record<string, unknown>> = {};
  const outputs: Record<string, GeneratedOutputRef> = {};

  function setData(
    url: string,
    data: Record<string, unknown>,
    generatedOutput?: GeneratedOutputRef
  ) {
    dictionary[url] = data;
    if (generatedOutput) outputs[url] = generatedOutput;
    else delete outputs[url];
  }

  async function getData(url: string, options?: { allowExternalUrl?: boolean }) {
    const { allowExternalUrl } = options ?? {};
    const data = dictionary[url] ?? {};
    const generatedOutput = outputs[url];
    delete dictionary[url];
    delete outputs[url];
    if (!allowExternalUrl && !isOrchestratorUrl(url)) return;
    const filename = url.substring(url.lastIndexOf('/')).split('?')[0];
    // Callers expect undefined on failure (drag-and-drop doesn't catch), so report and absorb it.
    const file = await fetchBlobAsFile(url, filename, {
      idleTimeoutMs: MEDIA_IDLE_TIMEOUT_MS,
    }).catch((e: unknown) => {
      reportFetchFailure(url, e);
      return null;
    });
    if (!file) return;
    return { file, data, generatedOutput };
  }

  async function getAllData(options?: { allowExternalUrl?: boolean }) {
    return await Promise.all(Object.keys(dictionary).map((url) => getData(url, options))).then(
      (data) => data.filter(isDefined)
    );
  }

  return { setData, getData, getAllData };
}

export const mediaDropzoneData = MediaDropzoneData();
