import type { Env } from './env';
import { revokeAndCleanupStaleDevices, type RevokeCleanupResult } from './revokeAndCleanup';

export interface RunSummary {
	startedAt: string;
	finishedAt: string;
	revokeCleanup: RevokeCleanupResult;
}

/**
 * The full pipeline: revoke stale devices and sweep revoked registrations. Shared by the cron
 * `scheduled()` handler and the authenticated `/run` HTTP endpoint (Cloudflare has no dashboard
 * "run now" for deployed cron triggers, so the Worker exposes its own).
 */
export async function runScheduledTasks(env: Env): Promise<RunSummary> {
	const startedAt = new Date();
	console.log(`cf-zt-logoff run starting at ${startedAt.toISOString()}`);

	const revokeCleanup = await revokeAndCleanupStaleDevices(env, startedAt);

	const finishedAt = new Date();
	console.log(`cf-zt-logoff run complete (${finishedAt.getTime() - startedAt.getTime()}ms)`);

	return { startedAt: startedAt.toISOString(), finishedAt: finishedAt.toISOString(), revokeCleanup };
}
