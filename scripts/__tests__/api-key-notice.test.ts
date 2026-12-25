import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Ledger,
  buildLookupSql,
  buildPlan,
  maskEmail,
  parseKeyList,
  readLedgerState,
  renderNotice,
  sendPlan,
  type LookupRow,
  type NoticeText,
} from '../api-key-notice/notice';

const TEXT: NoticeText = {
  one: {
    subject: 'Key {keys} was switched off',
    markdown:
      'Hi {username},\n\nYour key {keys} was switched off on {date}. [[optional]]Extra line.[[/optional]] Last line.',
  },
  many: {
    subject: '{count} keys were switched off',
    markdown:
      'Hi {username},\n\nYour keys {keys} were switched off on {date}. [[optional]]Extra line.[[/optional]]',
  },
};

const row = (over: Partial<LookupRow> = {}): LookupRow => ({
  keyId: 1,
  keyName: 'my key',
  type: 'User',
  hasClient: false,
  hasWorkerDevice: false,
  switchedOff: true,
  canReadEmail: true,
  userId: 10,
  username: 'alice',
  email: 'alice@example.com',
  deleted: false,
  ...over,
});

const plan = (
  rows: LookupRow[],
  ledger = new Map(),
  keys = rows.map((r) => ({ keyId: r.keyId }))
) => buildPlan({ keys, rows, ledger, sentence: 'auto' });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'api-key-notice-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('skip rules', () => {
  it.each([
    [{ switchedOff: false }, 'still active'],
    [{ type: 'Access' }, 'not a User key'],
    [{ hasClient: true }, 'has clientId'],
    [{ hasWorkerDevice: true }, 'has workerDeviceId'],
    [{ email: null }, 'owner has no email'],
    [{ email: '  ' }, 'owner has no email'],
    [{ deleted: true }, 'owner account deleted'],
  ] as const)('skips %o as "%s"', (over, reason) => {
    const p = plan([row(over)]);
    expect(p.emails).toEqual([]);
    expect(p.skipped).toEqual([{ keyId: 1, userId: 10, reason }]);
  });

  it('plans a switched-off User key whose owner has an email', () => {
    expect(plan([row()]).emails.map((e) => e.userId)).toEqual([10]);
  });

  it('reports a listed key the lookup did not return', () => {
    const p = buildPlan({ keys: [{ keyId: 99 }], rows: [], ledger: new Map(), sentence: 'auto' });
    expect(p.skipped).toEqual([{ keyId: 99, reason: 'not found' }]);
  });
});

describe('one email per owner', () => {
  it('names both keys of one owner in a single email', () => {
    const p = plan([
      row({ keyId: 1, keyName: 'a' }),
      row({ keyId: 2, keyName: 'b' }),
      row({ keyId: 3, userId: 11 }),
    ]);
    expect(p.emails.map((e) => [e.userId, e.keys.map((k) => k.keyId)])).toEqual([
      [10, [1, 2]],
      [11, [3]],
    ]);
    const m = renderNotice(TEXT, {
      username: 'alice',
      keyNames: ['a', 'b'],
      date: 'December 15th',
      withSentence: true,
    });
    expect(m.subject).toBe('two keys were switched off');
    expect(m.text).toContain('Your keys "a" and "b" were switched off on December 15th.');
  });

  it('keeps the sentence when either key could show the email', () => {
    const p = plan([row({ keyId: 1, canReadEmail: false }), row({ keyId: 2, canReadEmail: true })]);
    expect(p.emails[0].withSentence).toBe(true);
  });

  it('drops the sentence per key, by override, and for the whole run', () => {
    expect(plan([row({ canReadEmail: false })]).emails[0].withSentence).toBe(false);
    expect(plan([row()], new Map(), [{ keyId: 1, sentence: 'no' }]).emails[0].withSentence).toBe(
      false
    );
    expect(
      buildPlan({ keys: [{ keyId: 1 }], rows: [row()], ledger: new Map(), sentence: 'off' })
        .emails[0].withSentence
    ).toBe(false);
    const without = renderNotice(TEXT, {
      username: 'a',
      keyNames: ['k'],
      date: 'December 15th',
      withSentence: false,
    });
    expect(without.text).toContain('on December 15th. Last line.');
    expect(without.text).not.toContain('Extra line');
    expect(without.html).not.toContain('Extra line');
  });

  it('escapes the username and key name in the HTML', () => {
    const m = renderNotice(TEXT, {
      username: '<b>x</b>',
      keyNames: ['<img src=x>'],
      date: 'December 15th',
      withSentence: true,
    });
    expect(m.html).not.toContain('<img src=x>');
    expect(m.html).not.toContain('<b>x</b>');
    expect(m.html).toContain('&lt;img src=x&gt;');
  });
});

describe('ledger', () => {
  const sendAll = async (rows: LookupRow[], send = async () => undefined) => {
    const ledger = new Ledger(dir);
    const p = plan(rows, readLedgerState(ledger.read()));
    return sendPlan({ plan: p, text: TEXT, date: 'December 15th', ledger, send });
  };

  it('a second run over the same list sends nothing', async () => {
    const rows = [row({ keyId: 1 }), row({ keyId: 2, userId: 11 })];
    const sent: string[] = [];
    await sendAll(rows, async (m) => void sent.push(m.to));
    expect(sent).toHaveLength(2);
    const second = await sendAll(rows, async (m) => void sent.push(m.to));
    expect(second.sent).toEqual([]);
    expect(sent).toHaveLength(2);
  });

  it('a key added later for an owner already emailed gets its own email, naming only it', async () => {
    await sendAll([row({ keyId: 1 })]);
    const p = plan(
      [row({ keyId: 1 }), row({ keyId: 2, keyName: 'second' })],
      readLedgerState(new Ledger(dir).read())
    );
    expect(p.emails.map((e) => e.keys.map((k) => k.keyId))).toEqual([[2]]);
    expect(p.skipped).toEqual([{ keyId: 1, userId: 10, reason: 'already sent' }]);
  });

  it('records the claim before the send starts, and lists a claim with no outcome as unclear', async () => {
    const ledger = new Ledger(dir);
    let claimedBeforeSend = false;
    // A send that never returns stands in for a crash mid-send.
    const crashed = sendPlan({
      plan: plan([row()]),
      text: TEXT,
      date: 'December 15th',
      ledger,
      send: () => {
        claimedBeforeSend = ledger.read().some((e) => e.type === 'claim');
        return new Promise(() => undefined);
      },
    });
    void crashed;
    await new Promise((r) => setTimeout(r, 10));
    expect(claimedBeforeSend).toBe(true);
    const p = plan([row()], readLedgerState(ledger.read()));
    expect(p.emails).toEqual([]);
    expect(p.skipped).toEqual([{ keyId: 1, userId: 10, reason: 'unclear: may have been sent' }]);
  });

  it('stops on the first mail error and frees that key for a retry', async () => {
    const tried: number[] = [];
    const result = await sendAll(
      [row({ userId: 10, keyId: 1 }), row({ userId: 11, keyId: 2 })],
      async () => {
        tried.push(1);
        throw Object.assign(new Error('550 rejected alice@example.com'), { name: 'SmtpError' });
      }
    );
    expect(tried).toHaveLength(1);
    expect(result.stoppedAt).toEqual({ userId: 10, keyIds: [1], error: 'SmtpError' });
    const raw = readFileSync(join(dir, 'ledger.jsonl'), 'utf8');
    expect(raw).not.toContain('example.com');
    expect(plan([row({ keyId: 1 })], readLedgerState(new Ledger(dir).read())).emails).toHaveLength(
      1
    );
  });
});

describe('input and output', () => {
  it('reads ids with optional overrides and refuses anything else', () => {
    expect(parseKeyList('1\n2,no # note\n\n3,yes\n')).toEqual([
      { keyId: 1, sentence: undefined },
      { keyId: 2, sentence: 'no' },
      { keyId: 3, sentence: 'yes' },
    ]);
    expect(() => parseKeyList('civitai_abc123')).toThrow();
    expect(() => parseKeyList('1\n1')).toThrow(/twice/);
  });

  it('never selects the key value', () => {
    expect(buildLookupSql([1, 2])).not.toMatch(/k\.key\b|k\."key"/);
  });

  it('masks addresses', () => {
    expect(maskEmail('alice@example.com')).toBe('a***@e***.com');
  });
});

describe('cli', () => {
  const cli = resolve(__dirname, '../api-key-notice/cli.ts');
  const run = (args: string[]) => {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.startsWith('EMAIL_'))
    );
    try {
      return {
        code: 0,
        out: execFileSync('npx', ['tsx', cli, '--dir', dir, ...args], { env, encoding: 'utf8' }),
      };
    } catch (e) {
      const err = e as { status: number; stdout: string; stderr: string };
      return { code: err.status, out: err.stdout + err.stderr };
    }
  };

  beforeEach(() => {
    writeFileSync(join(dir, 'keys.txt'), '1\n');
    writeFileSync(join(dir, 'text.json'), JSON.stringify(TEXT));
    writeFileSync(join(dir, 'lookup.json'), JSON.stringify({ rows: [row()] }));
  });

  it('is a dry run unless --send is given', () => {
    const dry = run(['--date', 'December 15th']);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain('Dry run: nothing sent');
    expect(dry.out).toContain('a***@e***.com');
    expect(dry.out).not.toContain('alice@example.com');
    expect(existsSync(join(dir, 'ledger.jsonl'))).toBe(false);

    // Control: with --send the same run does try to send (and fails here, with no mail server set).
    const real = run(['--date', 'December 15th', '--send']);
    expect(real.code).toBe(1);
    expect(readFileSync(join(dir, 'ledger.jsonl'), 'utf8')).toContain('"failed"');
  }, 60_000);
});
