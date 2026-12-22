import { env } from '~/env/server';
import { resolveDatabaseEnvironment } from '~/env/database-target';
import { isSystemOrchestratorConfigured } from '~/server/services/orchestrator/system-token';

/** Every reason a scan-submitting one-off must not submit: results would be faked, or land in another
 *  environment. `target` is the run's --target flag. */
export function scanSubmitRefusals(target: string | undefined) {
  const refusals: string[] = [];
  const database = resolveDatabaseEnvironment();
  // Outside production without a credential, the scan request writes a fake Success instead of scanning.
  if (!isSystemOrchestratorConfigured()) refusals.push('no system orchestrator credential is set');
  if (target !== 'production' && target !== 'non-production')
    refusals.push('--target must be production or non-production');
  if (target !== database) refusals.push(`--target=${target} but the database is ${database}`);
  const callback = new URL(env.NEXTAUTH_URL);
  const localCallback =
    ['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(callback.hostname) ||
    callback.protocol !== 'https:';
  if (target === 'production' && localCallback)
    refusals.push(`results would be delivered to ${callback.origin}, not the production site`);
  return refusals;
}
