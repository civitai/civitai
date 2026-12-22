/** `v` normalised when it is an http(s) address — never `javascript:`, `data:`, `cid:` or a relative path. */
export const webUrl = (v: string | null | undefined): string | null => {
  if (!v) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
};

export const isWebUrl = (v: string | null | undefined): boolean => webUrl(v) !== null;
