import { Air } from '@civitai/orchestration-client';

/**
 * The global `@civitai/orchestration-client` stub stringifies every AIR to `''`. Installs a real
 * codec for a test whose assertion is the AIR, and returns the function that puts the stub back.
 */
export function installAirCodec() {
  const air = Air as unknown as Record<string, unknown>;
  const stub = air.stringify;
  air.stringify = ({ ecosystem, type, source, id, version, modelFileId }: Record<string, string>) =>
    `urn:air:${ecosystem}:${type}:${source}:${id}@${version}${
      modelFileId ? `+${modelFileId}` : ''
    }`;
  return () => {
    air.stringify = stub;
  };
}
