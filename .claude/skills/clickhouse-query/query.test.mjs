// node --test .claude/skills/clickhouse-query/query.test.mjs
// Runs the CLI against a fake ClickHouse on localhost. It never reaches the real one: host, user and
// password are set in the environment, which wins over any .env.
// QUERY_CLI=<path> runs the same cases against another copy of query.mjs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = process.env.QUERY_CLI || join(dirname(fileURLToPath(import.meta.url)), 'query.mjs');
const ROWS = [{ id: '1' }, { id: '2' }, { id: '3' }];
const ERROR = 'Code: 159. DB::Exception: Timeout exceeded: elapsed 30.1 seconds. (TIMEOUT_EXCEEDED)';

let server;
let host;
let answer;

before(async () => {
  server = createServer((req, res) => {
    let query = new URL(req.url, 'http://x').searchParams.get('query') || '';
    req.on('data', (chunk) => (query += chunk));
    req.on('end', () => answer(res, /FORMAT\s+JSONEachRow/.test(query) ? 'JSONEachRow' : 'JSON'));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  host = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

/** What ClickHouse sends for `rows`. `exception` is the key it adds when a query fails after it started to answer. */
const body = (format, rows, { count = rows.length, exception } = {}) =>
  format === 'JSON'
    ? JSON.stringify({ meta: [{ name: 'id', type: 'UInt64' }], data: rows, rows: count, ...(exception && { exception }) }, null, '\t')
    : rows.map((row) => `${JSON.stringify(row)}\n`).join('') + (exception ? `{"exception": ${JSON.stringify(exception)}}\n` : '');

function run(respond, args = ['SELECT id FROM t']) {
  answer = respond;
  return new Promise((done) => {
    const child = spawn(process.execPath, [cli, '--quiet', '--json', '--timeout', '5', ...args], {
      env: { ...process.env, CLICKHOUSE_HOST: host, CLICKHOUSE_USERNAME: 'default', CLICKHOUSE_PASSWORD: 'x' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (code) => done({ code, stdout, stderr }));
  });
}

function assertRefused({ code, stdout, stderr }, message) {
  assert.notEqual(code, 0, `exit code 0, stdout: ${stdout}`);
  assert.equal(stdout, '', 'a refused result must not reach stdout');
  assert.match(stderr, message);
}

test('a complete result is printed', async () => {
  const result = await run((res, format) => res.end(body(format, ROWS)));
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).rows, ROWS);
});

test('a complete result without rows is not an error', async () => {
  const result = await run((res, format) => res.end(body(format, [])));
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).rowCount, 0);
});

test('a column named exception is data, not an error', async () => {
  const rows = [{ exception: 'none' }];
  const result = await run((res, format) => res.end(body(format, rows)));
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).rows, rows);
});

test('an error row at the end is refused', async () => {
  const result = await run((res, format) => res.end(body(format, ROWS, { exception: ERROR })));
  assertRefused(result, /timed out|DB::Exception/);
});

test('an error text in the middle of the output is refused', async () => {
  const result = await run((res, format) => {
    const text = body(format, ROWS);
    res.end(`${text.slice(0, text.indexOf('"3"'))}\n${ERROR.replace('Timeout', 'Memory limit').replace(/TIMEOUT_EXCEEDED/, 'MEMORY_LIMIT_EXCEEDED')}`);
  });
  assertRefused(result, /Memory limit exceeded/);
});

test('an answer that stops between two rows is refused', async () => {
  const result = await run((res, format) => {
    const text = body(format, ROWS);
    res.end(text.slice(0, text.lastIndexOf('{')));
  });
  assertRefused(result, /cut off|incomplete/i);
});

test('an answer with fewer rows than the server counted is refused', async () => {
  const result = await run((res, format) => res.end(body(format, ROWS, { count: 4 })));
  assertRefused(result, /3 of 4 rows/);
});

test('a connection that breaks after some rows is refused', async () => {
  const result = await run((res, format) => {
    const text = body(format, ROWS);
    res.write(text.slice(0, text.length - 12), () => setTimeout(() => res.destroy(), 50));
  });
  assertRefused(result, /error/i);
});

test('an empty answer to a read is refused', async () => {
  assertRefused(await run((res) => res.end()), /cut off|incomplete/i);
  assertRefused(await run((res) => res.end(), ['--writable', 'SELECT id FROM t']), /cut off|incomplete/i);
});

test('an empty answer to a write is fine', async () => {
  for (const write of ['INSERT INTO t SELECT 1', 'WITH y AS (SELECT 1) INSERT INTO t SELECT * FROM y']) {
    const result = await run((res) => res.end(), ['--writable', write]);
    assert.equal(result.code, 0, `${write}: ${result.stderr}`);
    assert.equal(JSON.parse(result.stdout).rowCount, 0);
  }
});

test('an error status is refused', async () => {
  const result = await run((res) => {
    res.statusCode = 500;
    res.end('Code: 60. DB::Exception: Table default.t does not exist. (UNKNOWN_TABLE)');
  });
  assertRefused(result, /does not exist/);
});
