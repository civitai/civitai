import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  blankCommentsAndStrings,
  NATIVE_DIALOG_FILE_MAX,
  nativeDialogCallsIn,
  nativeDialogFindings,
  nativeDialogRefusal,
} from '@civitai/app-assistant/native-dialogs';
import type { ToolSet } from 'ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AppAssistantTools } from '../app-assistant/provider';
import type { OpenTools } from '../core/interfaces';
import { chosenApp } from '../test-support/chosen-app';
import { FakeSandboxService } from '../test-support/fake-sandbox';

/**
 * App Assistant's native dialog check: an App Block frame has no `allow-modals`, so the browser
 * skips window.confirm/alert/prompt/print and they return at once (confirm false). An app that asked
 * for Buzz approval with window.confirm read every answer as "declined" and did nothing. The check
 * finds such calls in the app's own source, and report_ready (the assistant's "done") is refused,
 * naming each file:line, until the app uses in-app UI instead.
 */

/** Each finding as `path:line call`, the shape the refusal names them in. */
const found = (path: string, text: string) =>
  nativeDialogCallsIn(path, text).map(({ path: p, line, call }) => `${p}:${line} ${call}`);

describe('nativeDialogCallsIn: what it finds', () => {
  it('each qualified dialog, on its own line', () => {
    const text = [
      'export function spend(price: number) {', // 1
      '  if (!window.confirm(`Spend ${price} Buzz?`)) return;', // 2
      "  globalThis.alert('Spent');", // 3
      "  const name = self.prompt('Name?');", // 4
      '  window?.print();', // 5
      '  window . showModalDialog("x");', // 6
      '}',
    ].join('\n');
    expect(found('src/App.tsx', text)).toEqual([
      'src/App.tsx:2 window.confirm',
      'src/App.tsx:3 globalThis.alert',
      'src/App.tsx:4 self.prompt',
      'src/App.tsx:5 window.print',
      'src/App.tsx:6 window.showModalDialog',
    ]);
  });

  it('each bare dialog that resolves to the global', () => {
    const text = [
      "const ok = confirm('Spend 7 Buzz?');", // 1
      'if (!ok) alert(`Cancelled ${ok}`);', // 2
      'const n = cond ? prompt("How many?") : 3;', // 3
    ].join('\n');
    expect(found('src/main.js', text)).toEqual([
      'src/main.js:1 confirm',
      'src/main.js:2 alert',
      'src/main.js:3 prompt',
    ]);
  });

  it("a markup file's script blocks and event-handler attributes", () => {
    const text = [
      '<p>Please confirm (once) and alert(nobody) in prose</p>', // 1: text, not code
      '<button onclick="return confirm(\'Sure?\')">Go</button>', // 2
      '<script type="module">', // 3
      "  window.alert('hi');", // 4
      '</script>',
    ].join('\n');
    expect(found('index.html', text)).toEqual([
      'index.html:2 confirm',
      'index.html:4 window.alert',
    ]);
  });

  it('a call inside a template expression is code, not template text', () => {
    expect(found('src/a.ts', 'const s = `${window.confirm("x") ? 1 : 2} confirm(`;')).toEqual([
      'src/a.ts:1 window.confirm',
    ]);
  });
});

describe('nativeDialogCallsIn: what it does not find', () => {
  it('member calls on another object', () => {
    const text = [
      "modal.confirm('Spend?');",
      "dialog?.alert('x');",
      'api.prompt(q);',
      'this.print();',
      'notWindow.confirm(1);',
      'mywindow.alert(2);',
    ].join('\n');
    expect(found('src/a.ts', text)).toEqual([]);
  });

  it('a function of the file’s own named confirm, declared or imported', () => {
    for (const text of [
      'function confirm(msg: string) { return true }\nconfirm("x");',
      'const confirm = (m: string) => true\nconfirm("x")',
      'const { confirm, close } = useConfirm()\nconfirm("Spend?")',
      "import { confirm } from './ui'\nconfirm('x')",
      "import { ask as confirm } from './ui'\nconfirm('x')",
      "import alert from './alert'\nalert('x')",
    ])
      expect(found('src/a.tsx', text), text).toEqual([]);
  });

  it('a destructured parameter or binding named confirm, defaults included', () => {
    for (const text of [
      'function Modal({ confirm, onClose }: Props) {\n  return <b onClick={() => confirm()} />;\n}',
      'const { confirm = noop } = props\nconfirm("x")',
      'export const Row = ({ a: confirm }) => confirm(1)',
    ])
      expect(found('src/a.tsx', text), text).toEqual([]);
    // A call inside an object literal is not a binding: still the global.
    expect(found('src/a.tsx', "items.map(() => ({ ok: confirm('x') }))")).toEqual([
      'src/a.tsx:1 confirm',
    ]);
  });

  it('JSX text that only reads as a call, and a private member', () => {
    const text = [
      '<p>Your prompt(s) are saved</p>',
      '<Text>Manage alert(s)</Text>',
      'class A { #confirm() { return 1 } run() { return this.#confirm() } }',
    ].join('\n');
    expect(found('src/a.tsx', text)).toEqual([]);
  });

  it('a definition or a signature named like a dialog', () => {
    const text = [
      'class Ui {',
      '  confirm(msg: string) {',
      '    return msg;',
      '  }',
      '}',
      'interface Asker { prompt(q: string): string }',
      'const o = { alert() { return 1 } };',
    ].join('\n');
    expect(found('src/a.ts', text)).toEqual([]);
  });

  it('comments and strings', () => {
    const text = [
      '// window.confirm("never")',
      '/* alert("x") */',
      "const s = 'confirm(1) window.alert(2)';",
      'const t = "prompt(3)";',
      'const u = `self.print()`;',
    ].join('\n');
    expect(found('src/a.ts', text)).toEqual([]);
  });

  it('a file under a skipped directory, a test, a declaration, a non-source file', () => {
    const call = "window.confirm('x');";
    for (const path of [
      'node_modules/lib/index.js',
      'dist/assets/index.js',
      'build/app.js',
      'src/__tests__/App.test.tsx',
      'src/App.spec.ts',
      'src/types.d.ts',
      'scratch/probe.ts',
      'src/dev/harness.tsx',
      'README.md',
      'styles.css',
    ])
      expect(found(path, call), path).toEqual([]);
    // The same call in the app's own source is a finding: the skip is the path, not the call.
    expect(found('src/App.tsx', call)).toEqual(['src/App.tsx:1 window.confirm']);
  });
});

describe('a file of thousands of calls', () => {
  it('reports its first NATIVE_DIALOG_FILE_MAX, in line order', () => {
    const lines = Array.from({ length: 5_000 }, (_, i) =>
      i % 2 ? "window.alert('x');" : 'alert(unclosed'
    );
    const findings = nativeDialogCallsIn('src/big.ts', lines.join('\n'));
    expect(NATIVE_DIALOG_FILE_MAX).toBe(20);
    expect(findings).toHaveLength(20);
    expect(findings.slice(0, 3).map(({ line, call }) => `${line} ${call}`)).toEqual([
      '1 alert',
      '2 window.alert',
      '3 alert',
    ]);
    expect(findings.at(-1)?.line).toBe(20);
  });
});

describe('blankCommentsAndStrings', () => {
  it('keeps every index and newline, and blanks only comment and string text', () => {
    const code = 'a("x") // c\n/* d\n*/ `t${b}u`';
    const blanked = blankCommentsAndStrings(code);
    expect(blanked).toHaveLength(code.length);
    expect(blanked).toBe('a(" ")     \n    \n   ` ${b} `');
  });
});

describe('nativeDialogRefusal', () => {
  it('names each file:line and says what to do instead', () => {
    const findings = nativeDialogFindings(
      new Map([
        ['src/b.ts', "\nalert('x');"],
        ['src/a.tsx', "window.confirm('Spend?');"],
      ])
    );
    expect(nativeDialogRefusal(findings, 'report_ready')).toBe(
      "Not ready yet. The app calls a native browser dialog at src/a.tsx:1 (window.confirm), src/b.ts:2 (alert). Native dialogs (confirm, alert, prompt, print) are blocked in an App Block frame and return immediately (confirm returns false, prompt null), so the app would act as if the user said no. Replace each with in-app UI: for a Buzz spend, an inline confirm button beside the action that shows the quoted price; for a notice, a status message near the action. If one is a function of the app's own, rename it; if it is text that only reads as a call, reword it. Then run the preview check, the tests and the typecheck again, and call report_ready again."
    );
  });

  it('names at most ten and counts the rest', () => {
    const text = Array.from({ length: 13 }, () => "alert('x');").join('\n');
    const refusal = nativeDialogRefusal(nativeDialogFindings(new Map([['a.js', text]])), 'x');
    expect(refusal).toContain('a.js:10 (alert) and 3 more.');
    expect(refusal).not.toContain('a.js:11');
  });
});

/**
 * The runner's build loop: report_ready, through the runner's own tools over a fake sandbox whose
 * `run_command` runs the runner's file read in a real shell over a real directory.
 */
describe('report_ready in the runner refuses an app that calls a native dialog', () => {
  let fake: FakeSandboxService;
  let opened: OpenTools[];
  let root: string;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'native-dialogs-'));
    fake = new FakeSandboxService();
    await fake.start();
    opened = [];
    fake.tools.set('read_file', (args) => {
      if (args.path !== 'my-app/block.manifest.json') throw new Error('ENOENT: no such file');
      const content = JSON.stringify({ blockId: 'my-app', name: 'Spender', version: '0.1.0' });
      return JSON.stringify({ path: args.path, size: content.length, truncated: false, content });
    });
    // The runner's file reads (`@@…@@` marked) run for real; the checks and anything else exit 0.
    fake.tools.set('run_command', (args) => {
      const command = String(args.command);
      if (!/@@[a-z]+-[0-9a-f]+@@/.test(command)) return `exit_code: 0\ntimed_out: false\n---\n`;
      return new Promise<string>((resolve) =>
        execFile('bash', ['-c', command], { cwd: root }, (err, stdout) => {
          const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
          resolve(`exit_code: ${code}\ntimed_out: false\n---\n${stdout}`);
        })
      );
    });
  });

  afterEach(async () => {
    await Promise.all(opened.map((tools) => tools.close()));
    await fake.stop();
    rmSync(root, { recursive: true, force: true });
  });

  function write(files: Record<string, string>) {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
  }

  const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

  async function open() {
    fake.add('my-app');
    const tools = await new AppAssistantTools({
      sandboxUrl: fake.url,
      // TEST-ONLY stand-in for a minted token: never a real credential.
      tokens: () => async (purpose) => `test-token-${purpose}`,
      log: quiet,
      wakePollMs: 5,
      wakeTimeoutMs: 5_000,
    }).open({
      userId: 'u-1',
      runId: 'run-1',
      conversationId: 'conv-1',
      page: { app: 'my-app' },
      history: chosenApp('my-app'),
      signal: new AbortController().signal,
    });
    opened.push(tools);
    return tools.tools;
  }

  let callId = 0;
  function call(tools: ToolSet, name: string, input: Record<string, unknown> = {}) {
    const tool = tools[name];
    if (!tool?.execute) throw new Error(`no tool ${name}`);
    return Promise.resolve(
      tool.execute(input as never, { toolCallId: `t-${++callId}`, messages: [] } as never)
    ) as Promise<Record<string, unknown>>;
  }

  async function passChecks(tools: ToolSet) {
    await call(tools, 'set_checklist', { items: [{ label: 'Spend Buzz', done: true }] });
    await call(tools, 'sandbox__preview_check');
    await call(tools, 'sandbox__run_command', { command: 'cd my-app && npm test' });
    await call(tools, 'sandbox__run_command', { command: 'cd my-app && npx tsc --noEmit' });
  }

  it('names the file:line, and the vendored copy is not read', async () => {
    write({
      'my-app/src/App.tsx':
        "export function App() {\n  const go = () => {\n    if (window.confirm('Spend 7 Buzz?')) spend();\n  };\n}\n",
      'my-app/node_modules/some-lib/index.js': "alert('vendored');\n",
    });
    const tools = await open();
    await passChecks(tools);
    expect(await call(tools, 'report_ready', { data: 'civitai' })).toMatchObject({
      error: expect.stringMatching(
        /^Not ready yet\. The app calls a native browser dialog at src\/App\.tsx:3 \(window\.confirm\)\. Native dialogs .* inline confirm button .* call report_ready again\.$/
      ),
    });
    // Never ready, so never offered for review.
    expect(await call(tools, 'submit_for_review')).toMatchObject({
      error: expect.stringMatching(/^Not ready yet\. Call report_ready first/),
    });
  });

  it('submit_for_review reads the files again: a dialog added after report_ready is refused', async () => {
    write({ 'my-app/src/App.tsx': 'export const App = () => null;\n' });
    const tools = await open();
    await passChecks(tools);
    expect(await call(tools, 'report_ready', { data: 'civitai' })).toMatchObject({ ready: true });
    // Changed behind the gate's back (nothing the gate hears of): the submit reads it again.
    write({ 'my-app/src/App.tsx': "export const App = () => null;\nalert('Spent');\n" });
    expect(await call(tools, 'submit_for_review')).toMatchObject({
      error: expect.stringMatching(
        /^Not ready yet\. The app calls a native browser dialog at src\/App\.tsx:2 \(alert\)\. .* call submit_for_review again\.$/
      ),
    });
  });

  it('the same app with an in-app confirm button is ready', async () => {
    write({
      'my-app/src/App.tsx':
        'export function App() {\n  return <button onClick={() => modal.confirm(price)}>Spend {price} Buzz</button>;\n}\n',
      'my-app/node_modules/some-lib/index.js': "alert('vendored');\n",
    });
    const tools = await open();
    await passChecks(tools);
    expect(await call(tools, 'report_ready', { data: 'civitai' })).toMatchObject({ ready: true });
  });
});
