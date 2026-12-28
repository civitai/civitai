import { describe, expect, it } from 'vitest';
import { mainAppServerOrigin } from './main-app';

describe('mainAppServerOrigin', () => {
  it('sends server calls to the in-cluster address when one is set', () => {
    expect(
      mainAppServerOrigin('http://main.ns.svc.cluster.local:3000/', 'https://civitai.com')
    ).toBe('http://main.ns.svc.cluster.local:3000');
  });

  it('falls back to the public origin when no in-cluster address is set', () => {
    expect(mainAppServerOrigin(undefined, 'https://civitai.com/models')).toBe(
      'https://civitai.com'
    );
    expect(mainAppServerOrigin('', 'https://civitai.com')).toBe('https://civitai.com');
  });
});
