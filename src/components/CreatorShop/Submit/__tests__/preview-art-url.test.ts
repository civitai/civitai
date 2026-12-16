import { describe, expect, it } from 'vitest';
import { previewArtUrl } from '~/components/CreatorShop/Submit/submit.util';
import { CosmeticType } from '~/shared/utils/prisma/enums';

const picked = 'blob:http://localhost/picked';
const uploaded = 'uploaded-image-id';

describe('previewArtUrl', () => {
  it('previews a sidebar background from the picked file before it uploads or passes its checks', () => {
    expect(
      previewArtUrl({
        type: CosmeticType.SidebarBackground,
        artOk: false,
        imageId: null,
        localUrl: picked,
      })
    ).toBe(picked);
  });

  it('keeps other types without a preview until the art is uploaded and passes', () => {
    expect(
      previewArtUrl({
        type: CosmeticType.ProfileDecoration,
        artOk: false,
        imageId: null,
        localUrl: picked,
      })
    ).toBeNull();
  });

  it('previews the uploaded art once it passes', () => {
    expect(
      previewArtUrl({ type: CosmeticType.Badge, artOk: true, imageId: uploaded, localUrl: picked })
    ).toBe(uploaded);
  });
});
