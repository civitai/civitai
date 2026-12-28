import type {
  RegistrationRecord,
  RegistrationStore,
} from '~/server/registry-adapter/registrations';
import { sha256Hex } from '~/server/registry-adapter/release';
import { decodeRedisString } from '~/server/redis/buffer-decode';
import { REDIS_SYS_KEYS, sysRedis, withSysReadDeadline } from '~/server/redis/client';

/**
 * Registrations (`registrations.ts`) on the system Redis: one hash per URN, and an index set of the
 * registered URNs. NO key carries a TTL: a lease's expiry is a time field the adapter judges by the
 * freeze rule, so neither a key expiring nor a store outage can drop a live tenant.
 *
 * Every write is one Lua script that writes the hash and the index together: `put` and `remove` a
 * compare-and-set on the record's lease id AND last heartbeat, `heartbeat` on its lease id. Every call runs under the system Redis read deadline
 * (`withSysReadDeadline`), so a hung store FAILS a call rather than parking it, and a failure
 * THROWS: `list` never answers an empty list for a store it could not read.
 */

const PREFIX = REDIS_SYS_KEYS.REGISTRY_ADAPTER.REGISTRATIONS;
export const registrationKey = (urn: string) => `${PREFIX}:${sha256Hex(urn).slice(0, 32)}` as const;
export const registrationIndexKey = `${PREFIX}:index` as const;

const FIELDS = ['urn', 'clientId', 'body', 'leaseId', 'registeredAt', 'lastHeartbeat'] as const;

/**
 * KEYS[1] the record, KEYS[2] the index; ARGV[1] and ARGV[2] the expected lease id and last
 * heartbeat ('' and '' for no record), then the record's fields in {@link FIELDS} order. 1 when
 * written, 0 when the stored version differed.
 */
export const PUT_SCRIPT = `
local lease = redis.call('HGET', KEYS[1], 'leaseId')
if lease == false then lease = '' end
local beat = redis.call('HGET', KEYS[1], 'lastHeartbeat')
if beat == false then beat = '' end
if lease ~= ARGV[1] or beat ~= ARGV[2] then return 0 end
redis.call('DEL', KEYS[1])
redis.call('HSET', KEYS[1], 'urn', ARGV[3], 'clientId', ARGV[4], 'body', ARGV[5], 'leaseId', ARGV[6], 'registeredAt', ARGV[7], 'lastHeartbeat', ARGV[8])
redis.call('SADD', KEYS[2], ARGV[3])
return 1
`;

/** KEYS[1] the record; ARGV[1] the lease id, ARGV[2] the time. 1 when renewed, 0 otherwise. */
export const HEARTBEAT_SCRIPT = `
if redis.call('HGET', KEYS[1], 'leaseId') ~= ARGV[1] then return 0 end
redis.call('HSET', KEYS[1], 'lastHeartbeat', ARGV[2])
return 1
`;

/**
 * KEYS[1] the record, KEYS[2] the index; ARGV[1] and ARGV[2] the expected lease id and last
 * heartbeat, ARGV[3] the URN. 1 when removed, 0 when the stored version differed.
 */
export const REMOVE_SCRIPT = `
if redis.call('HGET', KEYS[1], 'leaseId') ~= ARGV[1] then return 0 end
if redis.call('HGET', KEYS[1], 'lastHeartbeat') ~= ARGV[2] then return 0 end
redis.call('DEL', KEYS[1])
redis.call('SREM', KEYS[2], ARGV[3])
return 1
`;

/** The system Redis surface this store uses, so a test can hand in a fake. */
export type RegistrationRedis = {
  sMembers(key: string): Promise<Array<string | Buffer>>;
  hGetAll(key: string): Promise<Record<string, string | Buffer>>;
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
};

/** A stored hash as a record, or null for one this store did not write whole. */
function recordOf(
  raw: Record<string, string | Buffer> | null | undefined
): RegistrationRecord | null {
  if (!raw) return null;
  const f = (name: string) => {
    const v = raw[name];
    return v === undefined ? undefined : String(decodeRedisString(v));
  };
  const [urn, clientId, body, leaseId, registeredAt, lastHeartbeat] = FIELDS.map(f);
  if (!urn || !clientId || body === undefined || !leaseId) return null;
  const reg = Number(registeredAt);
  const beat = Number(lastHeartbeat);
  if (!Number.isFinite(reg) || !Number.isFinite(beat)) return null;
  return { urn, clientId, body, leaseId, registeredAt: reg, lastHeartbeat: beat };
}

export function createRedisRegistrationStore(
  client: RegistrationRedis = sysRedis as unknown as RegistrationRedis,
  deadline: <T>(p: Promise<T>) => Promise<T> = (p) => withSysReadDeadline(p)
): RegistrationStore {
  const get = async (urn: string) => {
    const r = recordOf(await deadline(client.hGetAll(registrationKey(urn))));
    // A record is the URN's only when it says so (a hash prefix collision reads as none).
    return r && r.urn === urn ? r : null;
  };
  const ok = (reply: unknown) => Number(reply) === 1;
  return {
    async list() {
      const urns = (await deadline(client.sMembers(registrationIndexKey))).map((u) =>
        String(decodeRedisString(u))
      );
      const records = await Promise.all(urns.map(get));
      return records.filter((r): r is RegistrationRecord => r !== null);
    },
    get,
    async put(record, expected) {
      return ok(
        await deadline(
          client.eval(PUT_SCRIPT, {
            keys: [registrationKey(record.urn), registrationIndexKey],
            arguments: [
              expected?.leaseId ?? '',
              expected ? String(expected.lastHeartbeat) : '',
              record.urn,
              record.clientId,
              record.body,
              record.leaseId,
              String(record.registeredAt),
              String(record.lastHeartbeat),
            ],
          })
        )
      );
    },
    async heartbeat(urn, leaseId, at) {
      return ok(
        await deadline(
          client.eval(HEARTBEAT_SCRIPT, {
            keys: [registrationKey(urn)],
            arguments: [leaseId, String(at)],
          })
        )
      );
    },
    async remove(urn, expected) {
      return ok(
        await deadline(
          client.eval(REMOVE_SCRIPT, {
            keys: [registrationKey(urn), registrationIndexKey],
            arguments: [expected.leaseId, String(expected.lastHeartbeat), urn],
          })
        )
      );
    },
  };
}
