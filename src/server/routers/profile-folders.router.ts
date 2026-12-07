import {
  createFolderHandler,
  getFolderItemsHandler,
  getFoldersForItemHandler,
  getProfileFolderHandler,
  getProfileFoldersHandler,
  setFolderRowsHandler,
  setFolderShowcaseHandler,
} from '~/server/controllers/profile-folders.controller';
import {
  createFolderInput,
  getFolderItemsInput,
  getFoldersForItemInput,
  getProfileFolderInput,
  getProfileFoldersInput,
  setFolderRowsInput,
  setFolderShowcaseInput,
} from '~/server/schema/profile-folders.schema';
import {
  guardedProcedure,
  isFlagProtected,
  protectedProcedure,
  publicProcedure,
  router,
} from '~/server/trpc';
import { TokenScope } from '~/shared/constants/token-scope.constants';

export const profileFoldersRouter = router({
  getAll: publicProcedure
    .use(isFlagProtected('profileFolders'))
    .meta({ requiredScope: TokenScope.UserRead })
    .input(getProfileFoldersInput)
    .query(getProfileFoldersHandler),
  get: publicProcedure
    .use(isFlagProtected('profileFolders'))
    .meta({ requiredScope: TokenScope.UserRead })
    .input(getProfileFolderInput)
    .query(getProfileFolderHandler),
  getItems: protectedProcedure
    .use(isFlagProtected('profileFolders'))
    .meta({ requiredScope: TokenScope.UserRead })
    .input(getFolderItemsInput)
    .query(getFolderItemsHandler),
  getForItem: protectedProcedure
    .use(isFlagProtected('profileFolders'))
    .meta({ requiredScope: TokenScope.UserRead })
    .input(getFoldersForItemInput)
    .query(getFoldersForItemHandler),
  create: guardedProcedure
    .use(isFlagProtected('profileFolders'))
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(createFolderInput)
    .mutation(createFolderHandler),
  setShowcase: guardedProcedure
    .use(isFlagProtected('profileFolders'))
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(setFolderShowcaseInput)
    .mutation(setFolderShowcaseHandler),
  setRows: guardedProcedure
    .use(isFlagProtected('profileFolders'))
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(setFolderRowsInput)
    .mutation(setFolderRowsHandler),
});
