import { Anchor, Text, useComputedColorScheme } from '@mantine/core';
import { IconShieldOff } from '@tabler/icons-react';
import { useRouter } from 'next/router';
import type { FC, Ref } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertWithIcon } from '~/components/AlertWithIcon/AlertWithIcon';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { QUANT_STUDIO_SITE_PATH } from '~/shared/constants/quant-studio.constants';
import { quantStudioUrl } from '~/utils/quant-studio-url';

type QuantLocation = { view: 'home' } | { view: 'new'; modelVersionId?: number; format?: string };

const TAG = 'civitai-quant-studio';
const StudioTag = TAG as unknown as FC<{ ref: Ref<HTMLElement> }>;
type StudioElement = HTMLElement & { host?: unknown; location?: QuantLocation };

function hrefFor(location: QuantLocation) {
  if (location.view === 'home') return QUANT_STUDIO_SITE_PATH;
  const params = new URLSearchParams();
  if (location.modelVersionId) params.set('modelVersionId', String(location.modelVersionId));
  if (location.format) params.set('format', location.format);
  return `${QUANT_STUDIO_SITE_PATH}/new${params.size ? `?${params}` : ''}`;
}

/**
 * Hosts Quant Studio's <civitai-quant-studio> element on civitai.com, the way the Training Studio
 * is embedded (docs/training-studio-web-component.md): the element renders the view this route
 * names, and its server calls go through /api/quant-studio/studio/* as this user.
 */
export function QuantStudioEmbed({ view }: { view: QuantLocation['view'] }) {
  const studioUrl = quantStudioUrl();
  const ref = useRef<HTMLElement>(null);
  const [scriptBlocked, setScriptBlocked] = useState(false);
  const [elReady, setElReady] = useState(false);
  const router = useRouter();
  const routerRef = useRef(router);
  routerRef.current = router;
  const shareEnabled = !!useFeatureFlags().quantStudioShare;

  const { modelVersionId, format } = router.query;
  const location = useMemo<QuantLocation>(() => {
    if (view === 'home') return { view };
    const id = Number(modelVersionId);
    return {
      view,
      modelVersionId: Number.isInteger(id) && id > 0 ? id : undefined,
      format: typeof format === 'string' ? format : undefined,
    };
  }, [view, modelVersionId, format]);
  const locationRef = useRef(location);
  locationRef.current = location;

  useEffect(() => {
    const bust = process.env.NODE_ENV === 'development' ? `?v=${Date.now()}` : '';
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = `${studioUrl}/element/${TAG}.css${bust}`;
    document.head.appendChild(link);

    // One module script per document: removing it would not un-run it.
    if (!document.head.querySelector('script[data-civitai-quant-studio]')) {
      const script = document.createElement('script');
      script.type = 'module';
      script.dataset.civitaiQuantStudio = '';
      script.src = `${studioUrl}/element/${TAG}.js${bust}`;
      script.onerror = () => {
        script.remove();
        setScriptBlocked(true);
      };
      document.head.appendChild(script);
    }

    let cancelled = false;
    (async () => {
      await customElements.whenDefined(TAG);
      if (cancelled || !ref.current) return;
      // Set after upgrade: a property assigned before it would shadow the element's accessor.
      const el = ref.current as StudioElement;
      el.host = {
        studioServer: (path: string, init?: RequestInit) =>
          fetch(`/api/quant-studio/studio/${path.replace(/^\/?api\//, '')}`, init),
        config: { civitaiUrl: window.location.origin, shareEnabled },
        hrefFor,
        navigate: (next: QuantLocation) => routerRef.current.push(hrefFor(next)),
      };
      el.location = locationRef.current;
      setElReady(true);
    })();

    return () => {
      cancelled = true;
      link.remove();
    };
  }, [studioUrl, shareEnabled]);

  useEffect(() => {
    if (elReady && ref.current) (ref.current as StudioElement).location = location;
  }, [elReady, location]);

  const colorScheme = useComputedColorScheme('dark');
  useEffect(() => {
    ref.current?.classList.toggle('light', colorScheme === 'light');
  }, [elReady, colorScheme]);

  return (
    <div className="mx-auto max-w-[1100px] p-4 sm:p-6">
      {scriptBlocked ? <StudioBlockedNotice studioUrl={studioUrl} /> : <StudioTag ref={ref} />}
    </div>
  );
}

function StudioBlockedNotice({ studioUrl }: { studioUrl: string }) {
  const studio = new URL(studioUrl, window.location.href);
  return (
    <AlertWithIcon
      icon={<IconShieldOff size={16} />}
      iconColor="yellow"
      color="yellow"
      size="sm"
      title="Quant Studio could not load"
    >
      <Text size="sm">
        An ad blocker or content blocker may be blocking it, since it loads from {studio.host}.
        Allow {window.location.hostname} in your blocker and reload the page, or{' '}
        <Anchor href={studio.origin} size="sm">
          open {studio.host} directly
        </Anchor>
        . If nothing is blocking it, Quant Studio may be unavailable right now; please try again
        later.
      </Text>
    </AlertWithIcon>
  );
}
