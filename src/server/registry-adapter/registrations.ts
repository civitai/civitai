/**
 * Service self-registration: a platform service registers its own `service@v1` entity on this
 * source's `service` stream, and keeps it there with a lease, instead of an operator setting its
 * endpoint in this adapter's environment.
 *
 * The API (`/registrations/v1`, on the HTTP binding's server; {@link createRegistrationRoutes}),
 * every call `Authorization: Bearer <hub access token>`:
 *   - `PUT /registrations/v1/services/{urn}`, body a `service@v1` body: registers or updates it.
 *     201 new, 200 updated, answering `{ urn, leaseId, leaseExpiresAt, heartbeatSeconds, ttlSeconds }`.
 *   - `POST /registrations/v1/services/{urn}/heartbeat`, body `{ leaseId }`: renews the lease,
 *     answering 200 `{ leaseExpiresAt }`; 404 when the registration or its lease is gone (or the
 *     lease id is not the current one), and the client must register again.
 *   - `DELETE /registrations/v1/services/{urn}`: 204; the entity leaves the stream on the next poll.
 *
 * Who may register: a hub access token issued for this source (`aud` its resource URL), of a client
 * acting as itself (`sub == client_id`, no user), carrying the role {@link SERVICE_REGISTRANT_ROLE},
 * whose client is listed in `REGISTRY_ADAPTER_REGISTRANTS` ({@link parseRegistrants}) with the URN
 * prefixes and endpoint hosts it may register. That list is separate from the service clients that
 * may READ (`REGISTRY_ADAPTER_SERVICE_CLIENTS`): registering grants no reads. The platform's own
 * URNs ({@link isReservedUrn}) are never registrable, whatever a prefix says. A registered body
 * carries only the service@v1 schema's own top-level fields ({@link SCHEMA_FIELDS}), and never `app`:
 * the registry signs what it publishes.
 *
 * Leases: {@link LEASE_TTL_SECONDS}, renewed by a heartbeat every {@link HEARTBEAT_SECONDS} (a
 * client adds up to ±20% jitter, so the clients of one deploy do not beat in step). A lease is
 * expired only when `now - max(lastHeartbeat, processStart, storeRecoveredAt) > TTL` (the FREEZE
 * rule, {@link leaseExpired}): an outage of this adapter, or of the store, stops the clock rather
 * than expiring every tenant at once when it ends.
 *
 * Publication (`buildEntitiesPerRead` in `entities.ts`): each poll's `service` set is the env-built
 * platform entities, any registered entity of the same URN REPLACING the env one (so a service
 * moves from its env setting by registering a byte-identical body first, then the setting is
 * removed, with no gap), plus the registered entities of new URNs, minus expired leases. A
 * registration that no longer matches its client's grant (the list changed) is not published
 * either. A store read that fails makes the `service` stream unavailable, never empty.
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ValidateFunction } from 'ajv';
import { wwwAuthenticate } from '~/server/registry-adapter/auth';
import {
  APP_CATALOG_URN,
  APP_STORAGE_URN,
  APP_SUBMIT_URN,
  APP_WORKFLOWS_URN,
  BLOCK_TOKEN_EXCHANGE_URN,
  REGISTRATION_URN,
  RUNTIME_URN,
  checkServiceUrl,
  serviceEntity,
} from '~/server/registry-adapter/entities';
import type { RegisteredServices } from '~/server/registry-adapter/entities';
import { newValidator } from '~/server/registry-adapter/json-schema';
import type { Entity } from '~/server/registry-adapter/protocol';
import { compareCodeUnits } from '~/server/registry-adapter/release';
import { ENTITY_SCHEMA_DOCUMENTS } from '~/server/registry-adapter/schemas';
import { REGISTRY_NAMESPACE, SERVICE_SCHEMA, registryUrn } from '~/server/registry-adapter/urn';

/** The role a hub service token must carry at this source to register (RFC 9068 `roles`). */
export const SERVICE_REGISTRANT_ROLE = 'ServiceRegistrant';
/** Where the registration API is served (`serve.ts` routes every path under it here). */
export const REGISTRATIONS_PATH = '/registrations';
const SERVICES_PATH = `${REGISTRATIONS_PATH}/v1/services/`;
const HEARTBEAT_SUFFIX = '/heartbeat';

export const LEASE_TTL_SECONDS = 300;
export const HEARTBEAT_SECONDS = 60;
export const MAX_REGISTRATIONS_TOTAL = 200;
/** A request body larger than this answers 413. */
export const MAX_BODY_BYTES = 8 * 1024;

/** What one registrant may register: URN prefixes (whole segments) and endpoint hosts. */
export type RegistrantGrant = { urnPrefixes: readonly string[]; endpointHosts: readonly string[] };
export type Registrants = ReadonlyMap<string, RegistrantGrant>;

const isStringList = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((s) => typeof s === 'string' && s.trim() !== '' && s === s.trim());

/**
 * `REGISTRY_ADAPTER_REGISTRANTS`: JSON `{ "<clientId>": { "urnPrefixes": [...], "endpointHosts":
 * [...] } }`. Unset or empty: `null`, registration off. Anything malformed (not JSON, not that shape,
 * an empty client id, a prefix outside this namespace) is ALSO `null`, with a `warning` to log: a
 * bad list never stops the adapter and never grants anything. A host is compared to an endpoint's
 * `host` (lower-cased, with its port when it names one).
 */
export function parseRegistrants(raw: string | undefined): {
  registrants: Registrants | null;
  warning?: string;
} {
  if (raw === undefined || raw.trim() === '') return { registrants: null };
  const invalid = (why: string) => ({
    registrants: null,
    warning: `REGISTRY_ADAPTER_REGISTRANTS is invalid (${why}); service registration is off`,
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return invalid('not JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return invalid('not a JSON object');
  }
  const out = new Map<string, RegistrantGrant>();
  for (const [clientId, grant] of Object.entries(parsed)) {
    if (clientId.trim() === '' || clientId !== clientId.trim())
      return invalid('a client id is empty');
    const { urnPrefixes, endpointHosts } = (grant ?? {}) as Partial<Record<string, unknown>>;
    if (!isStringList(urnPrefixes) || !isStringList(endpointHosts)) {
      return invalid(`client ${clientId} needs urnPrefixes and endpointHosts string lists`);
    }
    if (!urnPrefixes.every((p) => p.startsWith(`urn:${REGISTRY_NAMESPACE}:`))) {
      return invalid(`a prefix of client ${clientId} is outside urn:${REGISTRY_NAMESPACE}:`);
    }
    out.set(clientId, {
      urnPrefixes: [...urnPrefixes],
      endpointHosts: endpointHosts.map((h) => h.toLowerCase()),
    });
  }
  if (out.size === 0) return invalid('no client');
  return { registrants: out };
}

const SEGMENT_END = /[:/@]/;

/**
 * Whether `prefix` covers `urn` on whole segments: `urn` starts with it, and either the prefix ends
 * at a separator (`:`, `/`, `@`) or the URN does right after it. So `…:service/app-search@` covers
 * `…:service/app-search@1`, and `…:service/app` covers `…:service/app@1` but never
 * `…:service/app-search@1`.
 */
export function prefixCovers(prefix: string, urn: string): boolean {
  if (prefix === '' || !urn.startsWith(prefix)) return false;
  if (urn.length === prefix.length) return true;
  return SEGMENT_END.test(prefix[prefix.length - 1]) || SEGMENT_END.test(urn[prefix.length]);
}

/**
 * The platform's own URNs: the runtime record, the site's app APIs, the block token exchange and
 * the registration API itself. Each is reserved in every major (`…/{name}@` covers them all), and
 * every runtime URN is.
 */
export const RESERVED_URNS: readonly string[] = [
  RUNTIME_URN,
  APP_CATALOG_URN,
  APP_STORAGE_URN,
  APP_WORKFLOWS_URN,
  APP_SUBMIT_URN,
  BLOCK_TOKEN_EXCHANGE_URN,
  REGISTRATION_URN,
];
const RESERVED_PREFIXES = [
  `urn:${REGISTRY_NAMESPACE}:runtime/`,
  ...RESERVED_URNS.map((u) => u.slice(0, u.lastIndexOf('@') + 1)),
];

/** Whether `urn` is one of the platform's own ({@link RESERVED_URNS}): never registrable. */
export function isReservedUrn(urn: string): boolean {
  const lower = urn.toLowerCase();
  return RESERVED_PREFIXES.some((p) => lower.startsWith(p.toLowerCase()));
}

/** Whether `urn` is a service URN this source issues: `urn:apps.civitai.com:service/{name}@{major}`. */
export function isServiceUrn(urn: string): boolean {
  const m = /^urn:([^:]+):service\/([^@/]+)@([0-9]+)$/.exec(urn);
  if (!m || m[1] !== REGISTRY_NAMESPACE) return false;
  try {
    return registryUrn({ kind: 'service', name: m[2], major: Number(m[3]) }) === urn;
  } catch {
    return false;
  }
}

/** The stored state of one registration. Times are epoch milliseconds. */
export type RegistrationRecord = {
  urn: string;
  clientId: string;
  /** The registered `service@v1` body, as JSON. */
  body: string;
  leaseId: string;
  registeredAt: number;
  lastHeartbeat: number;
};

/**
 * The version of a stored record a write expects to replace: its lease AND its last heartbeat, so
 * a heartbeat that lands between a read and a write makes the write fail rather than be lost.
 */
export type RecordVersion = Pick<RegistrationRecord, 'leaseId' | 'lastHeartbeat'>;

/**
 * Where registrations are kept (`registrations.redis.ts`). `put` and `remove` are compare-and-set
 * on the record's {@link RecordVersion}, so two writers never lose each other's change silently.
 * Every method THROWS when the store cannot answer: a failed `list` must never read as no
 * registrations.
 */
export interface RegistrationStore {
  list(): Promise<RegistrationRecord[]>;
  get(urn: string): Promise<RegistrationRecord | null>;
  /** Writes `record` when the stored version is `expected` (null: no record). */
  put(record: RegistrationRecord, expected: RecordVersion | null): Promise<boolean>;
  /** Sets `lastHeartbeat` when the current lease id is `leaseId`. */
  heartbeat(urn: string, leaseId: string, at: number): Promise<boolean>;
  /** Removes the record when the stored version is `expected`. */
  remove(urn: string, expected: RecordVersion): Promise<boolean>;
}

/**
 * The FREEZE rule: a lease is expired only when more than the TTL has passed since the LATEST of
 * its last heartbeat, this process's start and the store's recovery from its last failure. Neither
 * an adapter restart nor a store outage then expires a tenant that kept beating (or would have).
 *
 * The rule alone would also revive a lease that had ALREADY expired when the anchor moved, so the
 * service remembers each lease it has seen expire and deletes its record ({@link createRegistrations},
 * `observe`): an expired lease is never judged again. What the rule can still revive, for at most
 * one TTL after a restart, is a lease that expired while no process was watching it.
 */
export function leaseExpired(
  lastHeartbeat: number,
  now: number,
  frozenUntil: { processStart: number; storeRecoveredAt: number }
): boolean {
  const since = Math.max(lastHeartbeat, frozenUntil.processStart, frozenUntil.storeRecoveredAt);
  return now - since > LEASE_TTL_SECONDS * 1000;
}

const SERVICE_SCHEMA_DOCUMENT = ENTITY_SCHEMA_DOCUMENTS.find(
  (d) => d.$id === SERVICE_SCHEMA
) as Record<string, unknown>;

/**
 * `schema` with every object that lists its `properties` and says nothing of others CLOSED
 * (`additionalProperties: false`), at every level. An object that declares its other properties
 * (`parameters`: any name, a string each) keeps that. A copy; `schema` is never changed.
 */
export function closedSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(closedSchema);
  if (typeof schema !== 'object' || schema === null) return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    // `properties` maps NAMES to schemas: close each schema, never treat the map as one.
    out[k] =
      k === 'properties' && typeof v === 'object' && v !== null
        ? Object.fromEntries(Object.entries(v).map(([name, sub]) => [name, closedSchema(sub)]))
        : k === 'examples' || k === 'enum' || k === 'const'
        ? v
        : closedSchema(v);
  }
  if ('properties' in out && !('additionalProperties' in out)) out.additionalProperties = false;
  return out;
}

/**
 * The schema a REGISTERED body is held to: the service@v1 schema, closed at every level
 * ({@link closedSchema}). The registry signs what it publishes, so a registrant gets no claim
 * signed that the schema does not define, at the top level or inside `auth`, `api` or `health`.
 * ({@link bodyRefusal} also refuses `app`: no claim to speak for an app it need not own.)
 */
export const REGISTERED_BODY_SCHEMA = closedSchema(SERVICE_SCHEMA_DOCUMENT) as Record<
  string,
  unknown
>;

let serviceValidator: ValidateFunction | undefined;
/**
 * Null when `body` is a valid registered body, else what is wrong with it: the offending field's
 * path, and for a field the schema does not define, its name.
 */
const serviceBodyError = (body: unknown): string | null => {
  serviceValidator ??= newValidator().compile(REGISTERED_BODY_SCHEMA);
  if (serviceValidator(body) === true) return null;
  const err = serviceValidator.errors?.[0];
  if (!err) return 'invalid';
  const extra = (err.params as { additionalProperty?: unknown }).additionalProperty;
  const at = err.instancePath === '' ? 'the body' : err.instancePath;
  return typeof extra === 'string'
    ? `${at}: field ${JSON.stringify(extra)} is not defined by the service@v1 schema`
    : `${at}: ${err.message ?? 'invalid'}`;
};

/** Why a URL of a registered body is refused, or null: https rules, then the client's hosts. */
function urlRefusal(
  raw: unknown,
  grant: RegistrantGrant,
  what: string
): { status: 403 | 422; message: string } | null {
  if (typeof raw !== 'string') return { status: 422, message: `${what} must be a string` };
  const checked = checkServiceUrl(raw);
  if (!checked.ok) return { status: 422, message: `${what} ${checked.reason}` };
  if (!grant.endpointHosts.includes(checked.url.host.toLowerCase())) {
    return { status: 403, message: `${what} host is not allowed for this client` };
  }
  return null;
}

/** Why a registered body is refused under `grant`, or null when it may be published. */
export function bodyRefusal(
  body: unknown,
  grant: RegistrantGrant
): { status: 403 | 422; message: string } | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { status: 422, message: 'the body must be a JSON object' };
  }
  if (Object.hasOwn(body, 'app')) {
    return { status: 422, message: 'a registered body may not name an app' };
  }
  const invalid = serviceBodyError(body);
  if (invalid !== null) {
    return { status: 422, message: `not a valid service@v1 body: ${invalid}` };
  }
  const b = body as { endpoint?: unknown; health?: { url?: unknown } };
  return (
    urlRefusal(b.endpoint, grant, 'endpoint') ??
    (b.health === undefined ? null : urlRefusal(b.health.url, grant, 'health.url'))
  );
}

/** Why `clientId` may not register `urn`, or null. Reserved first: no prefix can reach one. */
export function urnRefusal(
  urn: string,
  grant: RegistrantGrant
): { status: 403 | 422; message: string } | null {
  if (isReservedUrn(urn)) return { status: 403, message: 'this URN is reserved by the platform' };
  if (!grant.urnPrefixes.some((p) => prefixCovers(p, urn))) {
    return { status: 403, message: 'this URN is outside the prefixes allowed for this client' };
  }
  if (!isServiceUrn(urn)) {
    return {
      status: 422,
      message: `not a service URN: urn:${REGISTRY_NAMESPACE}:service/{name}@{major}`,
    };
  }
  return null;
}

/** One API answer: a status, a JSON body (none for 204) and extra headers. */
export type RegistrationResult = {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
};

const fail = (
  status: number,
  error: string,
  message: string,
  headers?: Record<string, string>
) => ({
  status,
  body: { error, message },
  ...(headers ? { headers } : {}),
});
const ERROR_OF: Record<number, string> = {
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  413: 'payload_too_large',
  422: 'invalid_body',
  429: 'too_many_registrations',
};
const refused = (r: { status: number; message: string }) =>
  fail(r.status, ERROR_OF[r.status] ?? 'error', r.message);

export type Registrations = {
  /** The live registered entities, for publication. THROWS when the store cannot be read. */
  published(): Promise<RegisteredServices>;
  register(clientId: string, urn: string, body: unknown): Promise<RegistrationResult>;
  heartbeat(clientId: string, urn: string, body: unknown): Promise<RegistrationResult>;
  remove(clientId: string, urn: string): Promise<RegistrationResult>;
  /**
   * Reads the store and deletes the records whose lease has expired, as every full read does. Run
   * on a timer too, so expired records are collected even while nobody subscribes to the stream.
   */
  sweep(): Promise<void>;
};

export function createRegistrations(opts: {
  store: RegistrationStore;
  registrants: Registrants;
  now?: () => number;
  log?: (line: string) => void;
}): Registrations {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => undefined);
  const { store, registrants } = opts;
  const freeze = { processStart: now(), storeRecoveredAt: 0 };
  let storeFailed = false;

  /** Every store call: a failure marks the store down, a success after one marks its recovery. */
  async function call<T>(op: () => Promise<T>): Promise<T> {
    let out: T;
    try {
      out = await op();
    } catch (err) {
      storeFailed = true;
      throw err;
    }
    if (storeFailed) {
      storeFailed = false;
      freeze.storeRecoveredAt = now();
    }
    return out;
  }

  /** The leases seen expired (`urn`, lease, heartbeat): never judged again by the freeze rule. */
  const seenExpired = new Set<string>();
  const versionKey = (r: RegistrationRecord) => `${r.urn}\n${r.leaseId}\n${r.lastHeartbeat}`;
  const expired = (r: RegistrationRecord) =>
    seenExpired.has(versionKey(r)) || leaseExpired(r.lastHeartbeat, now(), freeze);
  const version = (r: RegistrationRecord): RecordVersion => ({
    leaseId: r.leaseId,
    lastHeartbeat: r.lastHeartbeat,
  });

  /**
   * Every read of the whole store passes here: each lease that has expired is remembered as
   * expired, and its record deleted (compare-and-set on its version, so a heartbeat or register
   * that lands first wins and the record stays). A delete that fails is retried on the next read;
   * the lease stays expired meanwhile.
   */
  async function observe(records: readonly RegistrationRecord[]): Promise<void> {
    const present = new Set(records.map(versionKey));
    for (const key of seenExpired) if (!present.has(key)) seenExpired.delete(key);
    // Every record is judged BEFORE any delete runs, so no delete's outcome can move the freeze
    // anchor under a record still to be judged.
    const toDelete = records.filter(expired);
    for (const r of toDelete) seenExpired.add(versionKey(r));
    // Straight to the store, never through `call`: a failed delete must not mark the store down
    // (whose recovery would move the anchor and revive leases). It is logged and retried on the
    // next read; its lease stays expired meanwhile.
    for (const r of toDelete) {
      await store.remove(r.urn, version(r)).catch((err: unknown) => {
        log(
          `registration ${r.urn}: expired, delete failed (${
            err instanceof Error ? err.message : String(err)
          }); retried on the next read`
        );
        return false;
      });
    }
  }

  /** The last "not published" line per URN, so it is logged once per record, not every poll. */
  const loggedUnpublishable = new Map<string, string>();
  const expiresAt = (r: Pick<RegistrationRecord, 'lastHeartbeat'>) =>
    new Date(r.lastHeartbeat + LEASE_TTL_SECONDS * 1000).toISOString();

  /** The record's entity, or null when it is not publishable now (grant changed, body unreadable). */
  function publishable(r: RegistrationRecord): Entity | null {
    const grant = grantOf(r.clientId);
    if (!grant || urnRefusal(r.urn, grant) !== null) return null;
    let body: unknown;
    try {
      body = JSON.parse(r.body);
    } catch {
      return null;
    }
    if (bodyRefusal(body, grant) !== null) return null;
    return serviceEntity(r.urn, body);
  }

  /**
   * The one gate every call passes first: the client's grant, then the URN under it (reserved,
   * prefix, shape). The token check (`createRegistrantVerifier`) also refuses an unlisted client;
   * this is the service's own, so the API never relies on its caller for it.
   */
  const grantOf = (clientId: string) => registrants.get(clientId);
  function gate(
    clientId: string,
    urn: string
  ): { grant: RegistrantGrant } | { refused: RegistrationResult } {
    const grant = grantOf(clientId);
    if (!grant) return { refused: fail(403, 'forbidden', 'this client may not register services') };
    const why = urnRefusal(urn, grant);
    return why ? { refused: refused(why) } : { grant };
  }

  return {
    async published() {
      const records = await call(() => store.list());
      await observe(records);
      const entities: Entity[] = [];
      const unpublishable = new Set<string>();
      for (const r of records) {
        if (expired(r)) continue;
        const e = publishable(r);
        if (e) {
          entities.push(e);
          continue;
        }
        unpublishable.add(r.urn);
        const what = `${r.clientId}\n${r.leaseId}\n${r.body}`;
        if (loggedUnpublishable.get(r.urn) !== what) {
          loggedUnpublishable.set(r.urn, what);
          log(`registration ${r.urn} of ${r.clientId} not published: no longer allowed or valid`);
        }
      }
      for (const urn of loggedUnpublishable.keys()) {
        if (!unpublishable.has(urn)) loggedUnpublishable.delete(urn);
      }
      entities.sort((a, b) => compareCodeUnits(a.urn, b.urn));
      return { entities, key: entities.map((e) => `${e.urn}\t${e.rev}`).join('\n') };
    },

    async sweep() {
      await observe(await call(() => store.list()));
    },

    async register(clientId, urn, body) {
      const gated = gate(clientId, urn);
      if ('refused' in gated) return gated.refused;
      const { grant } = gated;
      const bodyWhy = bodyRefusal(body, grant);
      if (bodyWhy) return refused(bodyWhy);

      const records = await call(() => store.list());
      await observe(records);
      const at = now();
      const live = records.filter((r) => !expired(r));
      const current = records.find((r) => r.urn === urn) ?? null;
      const currentLive = current !== null && !expired(current);
      if (currentLive && current.clientId !== clientId) {
        return fail(409, 'conflict', 'this URN is registered by another client');
      }
      if (!currentLive) {
        if (live.length >= MAX_REGISTRATIONS_TOTAL) {
          return fail(
            429,
            'too_many_registrations',
            `at most ${MAX_REGISTRATIONS_TOTAL} registrations in all`
          );
        }
      }
      const record: RegistrationRecord = {
        urn,
        clientId,
        body: JSON.stringify(body),
        // An update keeps its lease, so a heartbeat loop already running keeps working.
        leaseId: currentLive ? current.leaseId : randomUUID(),
        registeredAt: currentLive ? current.registeredAt : at,
        lastHeartbeat: at,
      };
      // Compare-and-set against what was read. An update expects the live record's version. A new
      // registration, or a takeover, expects NO record: `observe` above deleted an expired one by
      // its version, so if its owner's heartbeat (on a process that still judges it live) landed
      // after the read, that delete failed, the record is still there, and this write fails too.
      const written = await call(() => store.put(record, currentLive ? version(current) : null));
      if (!written) return fail(409, 'conflict', 'the registration changed concurrently; retry');
      return {
        status: currentLive ? 200 : 201,
        body: {
          urn,
          leaseId: record.leaseId,
          leaseExpiresAt: expiresAt(record),
          heartbeatSeconds: HEARTBEAT_SECONDS,
          ttlSeconds: LEASE_TTL_SECONDS,
        },
      };
    },

    async heartbeat(clientId, urn, body) {
      const gated = gate(clientId, urn);
      if ('refused' in gated) return gated.refused;
      const leaseId = (body as { leaseId?: unknown } | null)?.leaseId;
      if (typeof leaseId !== 'string' || leaseId === '') {
        return fail(422, 'invalid_body', 'the body must be { leaseId }');
      }
      const gone = () => fail(404, 'not_found', 'no such registration or lease; register again');
      const current = await call(() => store.get(urn));
      if (!current || current.clientId !== clientId || current.leaseId !== leaseId) return gone();
      if (expired(current)) return gone();
      const at = now();
      if (!(await call(() => store.heartbeat(urn, leaseId, at)))) return gone();
      return { status: 200, body: { leaseExpiresAt: expiresAt({ lastHeartbeat: at }) } };
    },

    async remove(clientId, urn) {
      const gated = gate(clientId, urn);
      if ('refused' in gated) return gated.refused;
      const current = await call(() => store.get(urn));
      if (!current) return { status: 204 };
      if (current.clientId !== clientId) {
        return fail(409, 'conflict', 'this URN is registered by another client');
      }
      if (!(await call(() => store.remove(urn, version(current))))) {
        return fail(409, 'conflict', 'the registration changed concurrently; retry');
      }
      return { status: 204 };
    },
  };
}

/** A registrant's token as {@link VerifyRegistrant} finds it. */
export type RegistrantCheck =
  | { kind: 'ok'; clientId: string }
  /** Not a token this source accepts at all: 401. */
  | { kind: 'invalid' }
  /** A valid token that may not register: 403. */
  | { kind: 'forbidden'; message: string };

/** Verifies a registration call's bearer (`createRegistrantVerifier` in `auth.jwt.ts`). */
export type VerifyRegistrant = (token: string) => Promise<RegistrantCheck>;

/** The bearer of an `Authorization` header, or null. */
function bearerOf(header: string | string[] | undefined): string | null {
  const value = Array.isArray(header) ? header[header.length - 1] : header;
  const m = value ? /^Bearer\s+(\S+)\s*$/i.exec(value) : null;
  return m ? m[1] : null;
}

/** The request body, or null when it is larger than {@link MAX_BODY_BYTES}. */
async function readBody(req: IncomingMessage): Promise<string | null> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer | string>) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    size += buf.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The route of a path under {@link SERVICES_PATH}: the URN, and whether it is the heartbeat. */
function routeOf(pathname: string): { urn: string; heartbeat: boolean } | null {
  if (!pathname.startsWith(SERVICES_PATH)) return null;
  let rest = pathname.slice(SERVICES_PATH.length);
  // A service URN ends `@{major}`, so it never ends with the heartbeat suffix itself.
  const heartbeat = rest.endsWith(HEARTBEAT_SUFFIX);
  if (heartbeat) rest = rest.slice(0, -HEARTBEAT_SUFFIX.length);
  let urn: string;
  try {
    urn = decodeURIComponent(rest);
  } catch {
    return null;
  }
  return urn === '' ? null : { urn, heartbeat };
}

/**
 * The HTTP handler of every path under {@link REGISTRATIONS_PATH} (`serve.ts`), while registration
 * is on. The token is checked before anything else is read, the body only after the token passes.
 */
export function createRegistrationRoutes(opts: {
  registrations: Registrations;
  verify: VerifyRegistrant;
  /** The protected resource metadata URL, named by a 401's `WWW-Authenticate`. */
  resourceMetadataUrl?: string;
  onError?: (err: unknown) => void;
}): (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void> {
  const send = (res: ServerResponse, r: RegistrationResult) => {
    if (res.headersSent || res.writableEnded) return;
    const headers: Record<string, string> = { 'cache-control': 'no-store', ...r.headers };
    if (r.body === undefined) {
      res.writeHead(r.status, headers);
      res.end();
      return;
    }
    res.writeHead(r.status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(r.body));
  };
  const unauthorized = (message: string): RegistrationResult =>
    fail(401, 'invalid_token', message, {
      'www-authenticate': wwwAuthenticate('invalid_token', message, opts.resourceMetadataUrl),
    });

  return async (req, res, url) => {
    try {
      const route = routeOf(url.pathname);
      if (!route) return send(res, fail(404, 'not_found', `no route ${url.pathname}`));
      const method = req.method ?? 'GET';
      const allowed = route.heartbeat ? ['POST'] : ['PUT', 'DELETE'];
      if (!allowed.includes(method)) {
        return send(
          res,
          fail(405, 'method_not_allowed', `${method} is not allowed here`, {
            allow: allowed.join(', '),
          })
        );
      }
      const token = bearerOf(req.headers.authorization);
      if (!token) return send(res, unauthorized('a bearer token is required'));
      const check = await opts.verify(token);
      if (check.kind === 'invalid') return send(res, unauthorized('the token is not accepted'));
      if (check.kind === 'forbidden') return send(res, fail(403, 'forbidden', check.message));

      if (method === 'DELETE')
        return send(res, await opts.registrations.remove(check.clientId, route.urn));
      const raw = await readBody(req);
      if (raw === null) {
        return send(
          res,
          fail(413, 'payload_too_large', `the body is over ${MAX_BODY_BYTES} bytes`)
        );
      }
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        return send(res, fail(422, 'invalid_body', 'the body is not JSON'));
      }
      const result = route.heartbeat
        ? await opts.registrations.heartbeat(check.clientId, route.urn, body)
        : await opts.registrations.register(check.clientId, route.urn, body);
      return send(res, result);
    } catch (err) {
      // A store or key outage: never its own text, which can name a host.
      opts.onError?.(err);
      return send(res, fail(503, 'unavailable', 'unavailable'));
    }
  };
}
