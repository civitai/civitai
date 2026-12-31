// @vitest-environment happy-dom
import { readdirSync } from 'fs';
import path from 'path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  getModelViewSource,
  markModelViewSource,
  recordPathChange,
  resetModelViewSource,
  sourceFromDocument,
  sourceFromPath,
  tagNotificationUrl,
  withoutSourceTag,
} from '~/components/TrackView/model-view-source';

const ORIGIN = 'https://civitai.com';

describe('sourceFromPath', () => {
  it.each([
    ['/', 'home'],
    ['/home', 'home'],
    ['/models', 'models'],
    ['/models/12/a-model', 'other-model'],
    ['/models/create', 'other'],
    ['/search/models', 'search'],
    ['/images/5', 'media'],
    ['/posts/5', 'media'],
    ['/videos', 'media'],
    ['/user/someone', 'profile'],
    ['/user/someone/models', 'profile'],
    ['/user/account', 'other'],
    ['/collections/3', 'collections'],
    ['/articles/3/title', 'articles'],
    ['/generate', 'generator'],
    ['/bounties', 'other'],
    ['/imagesque', 'other'],
  ])('%s is %s', (pathname, source) => {
    expect(sourceFromPath(pathname)).toBe(source);
  });

  it('never counts a page of the site under /user as a creator profile', () => {
    const pages = readdirSync(path.resolve(__dirname, '../../../pages/user'))
      .filter((name) => !name.startsWith('[') && !name.includes('.module.'))
      .map((name) => name.replace(/\.tsx$/, ''));
    expect(pages).toContain('account');
    expect(pages.filter((page) => sourceFromPath(`/user/${page}`) !== 'other')).toEqual([]);
  });
});

describe('sourceFromDocument', () => {
  const from = (referrer: string, href = `${ORIGIN}/models/12`) =>
    sourceFromDocument({ href, referrer });

  it('reads our own pages by path and everything else by host', () => {
    expect(from(`${ORIGIN}/articles/3`)).toBe('articles');
    expect(from('https://civitai.red/')).toBe('other');
    expect(from('https://www.google.com/')).toBe('external');
    expect(from('https://notcivitai.com/models')).toBe('external');
    expect(from('')).toBe('external');
  });

  it('does not call a model its own "other model"', () => {
    expect(from(`${ORIGIN}/models/12/slug`)).toBe('other');
    expect(from(`${ORIGIN}/models/13/slug`)).toBe('other-model');
  });

  it('lets the notification tag win over the referrer', () => {
    const href = `${ORIGIN}/models/12?viewSource=notification`;
    expect(from(`${ORIGIN}/articles/3`, href)).toBe('notifications');
  });
});

describe('arrivals inside a tab', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    resetModelViewSource();
  });

  it('uses the page before the model, and ignores the model rewriting its own address', () => {
    recordPathChange('/collections/3', '/models/12');
    recordPathChange('/models/12', '/models/12/slug');
    expect(getModelViewSource(12)).toBe('collections');
    recordPathChange('/models/12/slug', '/models/13');
    expect(getModelViewSource(13)).toBe('other-model');
    expect(getModelViewSource(12)).toBeUndefined();
  });

  it('keeps the arrival while an image is open over the model', () => {
    recordPathChange('/articles/3', '/models/12');
    recordPathChange('/models/12', '/images/9');
    expect(getModelViewSource(12)).toBe('articles');
  });

  it('counts a marked click under its mark, once, and only for that model', () => {
    markModelViewSource('/models/12?dialog=commentThread', 'notifications');
    recordPathChange('/articles/3', '/models/12');
    expect(getModelViewSource(12)).toBe('notifications');

    recordPathChange('/models/12', '/');
    recordPathChange('/', '/models/12');
    expect(getModelViewSource(12)).toBe('home');

    markModelViewSource('/models/12', 'search');
    recordPathChange('/', '/models/13');
    expect(getModelViewSource(13)).toBe('home');
  });

  it('a click on a link that is not a model leaves no mark behind', () => {
    markModelViewSource('/models/12', 'search');
    markModelViewSource('/articles/3', 'notifications');
    recordPathChange('/', '/models/12');
    expect(getModelViewSource(12)).toBe('home');
  });
});

describe('the notification tag', () => {
  it.each([
    ['/models/12', '/models/12?viewSource=notification'],
    ['/models/12?dialog=a&b=1#c', '/models/12?dialog=a&b=1&viewSource=notification#c'],
    ['https://civitai.red/models/12', 'https://civitai.red/models/12?viewSource=notification'],
    ['/articles/3', '/articles/3'],
    ['https://example.com/models/12', 'https://example.com/models/12'],
    ['https://', 'https://'],
  ])('%s -> %s', (url, tagged) => {
    expect(tagNotificationUrl(url)).toBe(tagged);
  });

  it('comes off again and leaves the rest of the address alone', () => {
    const url = '/models/12/slug?modelVersionId=4&dialog=a#c';
    expect(withoutSourceTag(tagNotificationUrl(url))).toBe(url);
    expect(withoutSourceTag('/models/12?viewSource=notification')).toBe('/models/12');
    expect(withoutSourceTag(url)).toBeNull();
  });
});
