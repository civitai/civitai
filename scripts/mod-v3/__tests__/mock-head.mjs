// Preloaded into the minor-embed child by its tests so a media HEAD never leaves the box. MOCK_HEAD maps a
// substring of the url to a status (0 throws, as a failed request does), or to [status, location] for a redirect;
// any other url answers 200.
const statuses = JSON.parse(process.env.MOCK_HEAD ?? '{}');
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (init?.method !== 'HEAD') return realFetch(url, init);
  const hit = Object.keys(statuses).find((k) => String(url).includes(k));
  const [status, location] = [].concat(hit === undefined ? 200 : statuses[hit]);
  if (status === 0) throw new TypeError('fetch failed');
  return new Response(null, { status, headers: location ? { location } : {} });
};
