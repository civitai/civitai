/**
 * Media bytes from an upstream fetch, served from this app's origin: anything but plain image, video
 * (or, where allowed, audio) goes out as an opaque download, never as something a browser would render
 * as a document, and never into a shared cache. A ranged upstream answer passes its range through, so a
 * video can seek.
 */
export function mediaResponse(
  upstream: Response,
  { contentType, audio = false }: { contentType?: string | null; audio?: boolean } = {}
): Response {
  const type = (contentType ?? upstream.headers.get('content-type') ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const kinds = audio ? 'image|video|audio' : 'image|video';
  const headers: Record<string, string> = {
    'content-type':
      new RegExp(`^(${kinds})/[\\w.+-]+$`).test(type) && type !== 'image/svg+xml'
        ? type
        : 'application/octet-stream',
    'x-content-type-options': 'nosniff',
    'cache-control': 'private, no-store',
  };
  for (const name of ['content-length', 'content-range', 'accept-ranges']) {
    const value = upstream.headers.get(name);
    if (value) headers[name] = value;
  }
  return new Response(upstream.body, { status: upstream.status === 206 ? 206 : 200, headers });
}
