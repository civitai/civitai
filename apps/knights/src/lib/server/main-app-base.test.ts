import { afterEach, describe, expect, it } from 'vitest';
import { mainAppBase, mainAppPublicHost } from './main-app-base';

afterEach(() => {
  delete process.env.CIVITAI_APP_URL;
  delete process.env.CIVITAI_INTERNAL_URL;
});

describe('mainAppBase', () => {
  it('is the in-cluster address when CIVITAI_INTERNAL_URL is set, without a trailing slash', () => {
    process.env.CIVITAI_APP_URL = 'https://civitai.com';
    process.env.CIVITAI_INTERNAL_URL = 'http://main-app.internal:3000/';
    expect(mainAppBase()).toBe('http://main-app.internal:3000');
  });

  it('falls back to the public CIVITAI_APP_URL, then civitai.com', () => {
    process.env.CIVITAI_APP_URL = 'https://main.example/';
    expect(mainAppBase()).toBe('https://main.example');
    delete process.env.CIVITAI_APP_URL;
    expect(mainAppBase()).toBe('https://civitai.com');
  });
});

describe('mainAppPublicHost', () => {
  it('is the host of the public CIVITAI_APP_URL, never the in-cluster one', () => {
    process.env.CIVITAI_APP_URL = 'https://civitai.com';
    process.env.CIVITAI_INTERNAL_URL = 'http://main-app.internal:3000';
    expect(mainAppPublicHost()).toBe('civitai.com');
  });
});
