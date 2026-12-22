import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachmentsOf, inlineImageUrls } from '../freshdesk-attachments';
import { getTicketConversation, getTicketDetail } from '../freshdesk.service';

const INLINE = 'https://attachment.freshdesk.com/inline/attachment?token=abc';
const PDF = {
  id: 1,
  name: 'invoice.pdf',
  size: 2048,
  content_type: 'application/pdf',
  attachment_url:
    'https://s3.amazonaws.com/cdn.freshdesk.com/data/helpdesk/attachments/production/1/original/invoice.pdf?X-Amz-Expires=300',
};
const PNG = {
  ...PDF,
  id: 2,
  name: 'shot.png',
  content_type: 'image/png',
  attachment_url: PDF.attachment_url.replace('invoice.pdf', 'shot.png'),
};

describe('inlineImageUrls', () => {
  it('keeps http(s) src only, decoding entities, in document order', () => {
    const html = `<p><img src="${INLINE}&amp;x=1"><img src='cid:part1'><img src="data:image/png;base64,AA"><img src="/rel.png"><img alt="x" src="http://example.test/a.png"></p>`;
    expect(inlineImageUrls(html)).toEqual([`${INLINE}&x=1`, 'http://example.test/a.png']);
  });
});

describe('attachmentsOf', () => {
  it('loads inline images only from Freshdesk hosts', () => {
    const s3 =
      'https://s3.amazonaws.com/cdn.freshdesk.com/data/helpdesk/attachments/production/9/original/a.png';
    const otherBucket = 'https://s3.amazonaws.com/someone-else/a.png';
    const got = attachmentsOf(
      { html: `<img src="${s3}"><img src="${otherBucket}">` },
      'ticket',
      null
    );
    expect(got.map((a) => a.kind)).toEqual(['image', 'external']);
  });

  it('lists a URL repeated in one message once', () => {
    const got = attachmentsOf(
      {
        attachments: [PNG],
        html: `<img src="${INLINE}"><img src="${INLINE}"><img src="${PNG.attachment_url}">`,
      },
      'ticket',
      null
    );
    expect(got.map((a) => a.url)).toEqual([PNG.attachment_url, INLINE]);
  });

  it('maps uploads by content type and inline images by host', () => {
    const got = attachmentsOf(
      {
        attachments: [
          PDF,
          PNG,
          { name: 'no-url' },
          { ...PDF, name: 'script.pdf', attachment_url: 'javascript:alert(1)' },
        ],
        html: `<img src="${INLINE}"><img src="https://tracker.example.test/p.gif"><img src="https://anyone.freshdesk.com/p.gif">`,
      },
      'ticket',
      '2026-12-01T00:00:00Z'
    );
    expect(got.map((a) => [a.name, a.kind, a.upload, a.size])).toEqual([
      ['invoice.pdf', 'file', true, 2048],
      ['shot.png', 'image', true, 2048],
      ['Inline image 1', 'image', false, null],
      ['Inline image 2', 'external', false, null],
      ['Inline image 3', 'external', false, null],
    ]);
    expect(got.every((a) => a.from === 'ticket' && a.at === '2026-12-01T00:00:00Z')).toBe(true);
  });
});

describe('Freshdesk reads carry attachments', () => {
  const fetchMock = vi.fn();
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  beforeEach(() => {
    vi.stubEnv('FRESHDESK_API_KEY', 'test-key');
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("the ticket's uploads and inline description images", async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        id: 7,
        status: 2,
        subject: 's',
        description: `<p>see</p><img src="${INLINE}">`,
        attachments: [PDF],
      })
    );
    const res = await getTicketDetail('7');
    expect(res.status === 'found' && res.ticket.attachments.map((a) => a.name)).toEqual([
      'invoice.pdf',
      'Inline image 1',
    ]);
  });

  it("customer replies' files, even on a reply with no text; never a private note or an agent reply", async () => {
    const convo = (id: number, over: Record<string, unknown>) => ({
      id,
      incoming: true,
      private: false,
      body: '',
      body_text: '',
      created_at: `2026-12-0${id}T00:00:00Z`,
      attachments: [],
      ...over,
    });
    fetchMock.mockResolvedValueOnce(
      json([
        convo(3, { body: `<img src="${INLINE}">` }),
        convo(1, { attachments: [PNG] }),
        convo(2, { private: true, attachments: [PDF] }),
        convo(4, { incoming: false, attachments: [PDF] }),
      ])
    );
    const res = await getTicketConversation('7');
    expect(res.status === 'found' && res.attachments.map((a) => [a.name, a.from, a.at])).toEqual([
      ['shot.png', 'customer reply', '2026-12-01T00:00:00Z'],
      ['Inline image 1', 'customer reply', '2026-12-03T00:00:00Z'],
    ]);
  });

  it('a failed conversation read is unavailable, never an empty list', async () => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 429 }));
    const res = await getTicketConversation('7');
    expect(res.status).toBe('unavailable');
  });
});
