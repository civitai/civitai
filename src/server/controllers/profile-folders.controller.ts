import { credentialViews } from '~/server/services/oauth/enforce-token-scope';
import { relatedPostsBrowsingLevel } from '~/server/utils/browsing-level';
import type { Context, ProtectedContext } from '~/server/createContext';
import type {
  CreateFolderInput,
  GetFolderItemsInput,
  GetFoldersForItemInput,
  GetProfileFolderInput,
  GetProfileFoldersInput,
  SetFolderRowsInput,
  SetFolderShowcaseInput,
} from '~/server/schema/profile-folders.schema';
import { createFolder } from '~/server/services/collection.service';
import { setFolderShowcase } from '~/server/services/profile-folder-showcase.service';
import { getProfileFolders, setFolderRows } from '~/server/services/profile-folders.service';
import {
  getFolderItems,
  getFoldersForItem,
  getProfileFolder,
} from '~/server/services/profile-folder-reads.service';

export const createFolderHandler = ({
  input,
  ctx,
}: {
  input: CreateFolderInput;
  ctx: ProtectedContext;
}) =>
  createFolder({
    ...input,
    userId: ctx.user.id,
    isModerator: ctx.user.isModerator,
    ownerView: credentialViews(ctx).asOwner,
  });

export const setFolderShowcaseHandler = ({
  input,
  ctx,
}: {
  input: SetFolderShowcaseInput;
  ctx: ProtectedContext;
}) => setFolderShowcase({ ...input, userId: ctx.user.id });

export const setFolderRowsHandler = ({
  input,
  ctx,
}: {
  input: SetFolderRowsInput;
  ctx: ProtectedContext;
}) => setFolderRows({ ...input, userId: ctx.user.id });

export const getProfileFoldersHandler = ({
  input,
  ctx,
}: {
  input: GetProfileFoldersInput;
  ctx: Context;
}) =>
  getProfileFolders({
    ...input,
    viewerId: ctx.user?.id,
    isModerator: ctx.user?.isModerator,
    browsingLevel: relatedPostsBrowsingLevel(ctx, input.browsingLevel),
  });

export const getProfileFolderHandler = ({
  input,
  ctx,
}: {
  input: GetProfileFolderInput;
  ctx: Context;
}) =>
  getProfileFolder({
    ...input,
    viewerId: ctx.user?.id,
    isModerator: ctx.user?.isModerator,
    browsingLevel: relatedPostsBrowsingLevel(ctx, input.browsingLevel),
  });

export const getFolderItemsHandler = ({
  input,
  ctx,
}: {
  input: GetFolderItemsInput;
  ctx: ProtectedContext;
}) => getFolderItems({ ...input, userId: ctx.user.id });

export const getFoldersForItemHandler = ({
  input,
  ctx,
}: {
  input: GetFoldersForItemInput;
  ctx: ProtectedContext;
}) => getFoldersForItem({ ...input, userId: ctx.user.id });
