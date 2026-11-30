import { Registry } from 'prom-client';
import { describe, expect, it } from 'vitest';
import {
  createNeverServedMetrics,
  neverServedLine,
  reportNeverServed,
} from '~/server/registry-adapter/never-served';

const MODEL = 'urn:schema:civitai-schemas:model@v1';

/** A reporter on a fresh registry and a clock the test moves, with what it logged and counted. */
function setup() {
  const { registry, neverServed } = createNeverServedMetrics(new Registry());
  const logged: string[] = [];
  let at = 1_000_000;
  const report = reportNeverServed({
    counter: neverServed,
    log: (line) => logged.push(line),
    now: () => at,
  });
  const counted = async () =>
    Object.fromEntries(
      (await neverServed.get()).values.map((v) => [String(v.labels.binding), v.value])
    );
  return {
    registry,
    report,
    logged,
    counted,
    advance: (ms: number) => {
      at += ms;
    },
  };
}

describe('🔴 a request answered end before the caps and the token is counted, and logged at most once a minute per binding', () => {
  it('a burst of 7 is one line and a count of 7', async () => {
    const { report, logged, counted, advance } = setup();
    report('http', MODEL);
    for (let i = 0; i < 6; i++) {
      advance(1_000);
      report('http', `urn:schema:elsewhere.example:other-${i}@v1`);
    }
    expect(logged).toEqual([
      `subscription end: never served binding=http schema="${MODEL}" suppressed=0`,
    ]);
    expect(await counted()).toEqual({ http: 7, grpc: 0 });
  });

  it('after the window, the next line carries its own schema and the count held back', async () => {
    const { report, logged, counted, advance } = setup();
    report('http', MODEL);
    for (let i = 0; i < 4; i++) report('http', `urn:schema:elsewhere.example:other-${i}@v1`);
    advance(59_999);
    report('http', 'urn:schema:elsewhere.example:still-held@v1');
    advance(1);
    report('http', 'urn:schema:elsewhere.example:next-window@v1');
    expect(logged).toEqual([
      `subscription end: never served binding=http schema="${MODEL}" suppressed=0`,
      'subscription end: never served binding=http schema="urn:schema:elsewhere.example:next-window@v1" suppressed=5',
    ]);
    expect(await counted()).toEqual({ http: 7, grpc: 0 });
  });

  it('each binding has its own window', async () => {
    const { report, logged, counted } = setup();
    report('http', MODEL);
    report('grpc', MODEL);
    report('http', MODEL);
    report('grpc', MODEL);
    expect(logged).toEqual([
      `subscription end: never served binding=http schema="${MODEL}" suppressed=0`,
      `subscription end: never served binding=grpc schema="${MODEL}" suppressed=0`,
    ]);
    expect(await counted()).toEqual({ http: 2, grpc: 2 });
  });

  it('the counter is exposed by binding only, at zero for both from the start', async () => {
    const { registry } = setup();
    expect(await registry.getSingleMetricAsString('registry_adapter_never_served_total')).toBe(
      '# HELP registry_adapter_never_served_total Subscriptions answered end before the caps and the token, as this source can never serve them, by binding.\n' +
        '# TYPE registry_adapter_never_served_total counter\n' +
        'registry_adapter_never_served_total{binding="http"} 0\n' +
        'registry_adapter_never_served_total{binding="grpc"} 0'
    );
  });

  it('a schema with a newline is one escaped line, cut to 256 characters', () => {
    const schema = `urn:schema:x\nsubscription region: forged${'y'.repeat(400)}`;
    // 40 characters before the y's: "urn:schema:x" (12), the newline (1), "subscription region: forged" (27).
    expect(neverServedLine('grpc', schema, 3)).toBe(
      `subscription end: never served binding=grpc schema="urn:schema:x\\nsubscription region: forged${'y'.repeat(
        216
      )}" suppressed=3`
    );
  });
});
