import type { Env } from './env';
import { cfPaginate, cfPost, cfDelete } from './cloudflareApi';
import { fetchLatestTogglePerDevice, isStaleByToggle, type DeviceToggleState } from './warpChangeEvents';
import { subrequestBudgetFor, type SubrequestBudget } from './subrequestBudget';

/**
 * Runs `action` over `items` in batches of `concurrency`, reserving one unit of `budget` per item
 * before dispatching it. Stops (without throwing) as soon as the budget is spent, leaving the
 * remaining items unprocessed, safe here because staleness is recomputed fresh next run rather
 * than tracked as a persisted queue. `concurrency` defaults to 6 to match Cloudflare's guidance on
 * simultaneous connections awaiting response headers per invocation.
 */
async function processWithBudget<T>(
	items: T[],
	budget: SubrequestBudget,
	action: (item: T) => Promise<void>,
	concurrency = 6,
): Promise<{ processed: number; skipped: number }> {
	let processed = 0;
	let i = 0;
	while (i < items.length) {
		const batch: T[] = [];
		while (batch.length < concurrency && i < items.length) {
			if (!budget.tryConsume()) break;
			batch.push(items[i]);
			i++;
		}
		if (batch.length === 0) break;
		await Promise.all(batch.map(action));
		processed += batch.length;
	}
	return { processed, skipped: items.length - processed };
}

export interface PhysicalDevice {
	id: string;
	name?: string;
	active_registrations?: number;
	last_seen_at?: string;
	last_seen_user?: { email?: string };
}

export interface DeviceRegistration {
	id: string;
	name?: string;
	model?: string;
	device_type?: string;
	version?: string;
	status?: string;
	last_seen?: string;
	revoked_at?: string;
	user?: { email?: string };
}

export interface RevokeCleanupResult {
	devicesChecked: number;
	revoked: number;
	revokeFailed: number;
	registrationsDeleted: number;
	deleteFailed: number;
	/** True if this run stopped early because it hit its self-imposed subrequest budget (see subrequestBudget.ts). The rest will be picked up next run. */
	budgetExhausted: boolean;
}

function devicesUrl(accountId: string): string {
	return `https://api.cloudflare.com/client/v4/accounts/${accountId}/devices/physical-devices`;
}

function registrationsUrl(accountId: string): string {
	return `https://api.cloudflare.com/client/v4/accounts/${accountId}/devices/registrations`;
}

/**
 * Days a device's most recent WARP toggle-off may age before it's treated as stale. Must stay
 * well under 7 (see warpChangeEvents.ts). Default 3 leaves comfortable margin for a daily cron.
 */
export function revokeThresholdDays(env: Env): number {
	const parsed = parseInt(env.REVOKE_INACTIVE_DAYS ?? '', 10);
	return Number.isNaN(parsed) ? 3 : parsed;
}

export function revokeThreshold(env: Env, now: Date = new Date()): Date {
	return new Date(now.getTime() - revokeThresholdDays(env) * 24 * 60 * 60 * 1000);
}

/**
 * Whether devices with no DEX toggle data at all may be marked stale from `last_seen_at` alone.
 * Enabled unless `LAST_SEEN_FALLBACK` is explicitly "false", so an existing deployment that never
 * sets the variable keeps behaving exactly as before.
 */
export function lastSeenFallbackEnabled(env: Env): boolean {
	return env.LAST_SEEN_FALLBACK !== 'false';
}

/** The two inputs that decide staleness, resolved from env once per run/page render. */
export interface StalenessPolicy {
	/** A device's staleness signal must predate this instant for the device to count as stale. */
	staleBefore: Date;
	/** See `lastSeenFallbackEnabled`. */
	lastSeenFallback: boolean;
}

/** Exported so the admin UI can flag which devices are due for the next revoke pass. */
export function stalenessPolicy(env: Env, now: Date = new Date()): StalenessPolicy {
	return { staleBefore: revokeThreshold(env, now), lastSeenFallback: lastSeenFallbackEnabled(env) };
}

/**
 * The DEX toggle event is the primary signal, but some devices never appear in
 * `warp-change-events` at all (platform gap, or simply enrolled and never toggled). For those,
 * fall back to `last_seen_at`: a genuinely-connected device keeps refreshing it every ~120s
 * regardless of toggle state or real app usage, so it only goes stale once the device has
 * actually stopped connecting entirely, which is exactly what this fallback needs to be safe to
 * run unattended.
 *
 * That fallback is the only path that revokes a device which never actively toggled WARP off, so
 * it's what `LAST_SEEN_FALLBACK=false` switches off: with it disabled, a device with no toggle
 * data is never stale, no matter how old its `last_seen_at` is.
 */
export function isStaleDevice(device: PhysicalDevice, toggle: DeviceToggleState | undefined, policy: StalenessPolicy): boolean {
	if (toggle) return isStaleByToggle(toggle, policy.staleBefore);
	if (!policy.lastSeenFallback || !device.last_seen_at) return false;
	const lastSeen = new Date(device.last_seen_at);
	return !isNaN(lastSeen.getTime()) && lastSeen < policy.staleBefore;
}

/**
 * Revokes WARP sessions for devices whose most recent DEX toggle-off event is older than the
 * configured day threshold, then deletes every currently-revoked device registration
 * account-wide (including ones revoked by this run and any left over from before). Revoking
 * alone does not durably remove a device's ability to reconnect, see README for why both steps
 * run together.
 *
 * `physical-devices` IDs and `devices/registrations` IDs are different resources (a physical
 * device can back multiple registrations), so deletion always goes through the registrations
 * list rather than reusing a physical-device ID.
 */
export async function revokeAndCleanupStaleDevices(
	env: Env,
	now: Date = new Date(),
	budget: SubrequestBudget = subrequestBudgetFor(env),
): Promise<RevokeCleanupResult> {
	const dryRun = env.DRY_RUN === 'true';
	const policy = stalenessPolicy(env, now);
	console.log(
		`Starting revoke pass: toggle-off threshold=${policy.staleBefore.toISOString()}, lastSeenFallback=${policy.lastSeenFallback}, ` +
			`dryRun=${dryRun}, plan=${env.WORKER_PLAN ?? 'free'}`,
	);

	const devices = await cfPaginate<PhysicalDevice>(devicesUrl(env.ACCOUNT_ID), env.API_TOKEN, {}, budget);
	console.log(`Fetched ${devices.length} devices.`);

	let toggles: Map<string, DeviceToggleState>;
	try {
		toggles = await fetchLatestTogglePerDevice(env, now, budget);
	} catch (err) {
		// Fail safe: if DEX is unreachable/unlicensed/unauthorized, revoke nothing this run rather
		// than guessing from a stale signal. The registration-cleanup backstop below still runs.
		console.error(`Failed to fetch DEX warp-change-events, skipping revoke decisions this run: ${(err as Error).message}`);
		toggles = new Map();
	}

	const staleDevices = devices.filter((device) => {
		const isActive = (device.active_registrations ?? 0) > 0;
		return isActive && isStaleDevice(device, toggles.get(device.id), policy);
	});

	let revoked = 0;
	let revokeFailed = 0;

	if (dryRun) {
		for (const device of staleDevices) {
			console.log(`DRY RUN: would revoke device ${device.id} (user ${device.last_seen_user?.email ?? 'unknown'})`);
			revoked++;
		}
	} else {
		const { skipped } = await processWithBudget(staleDevices, budget, async (device) => {
			const email = device.last_seen_user?.email ?? 'unknown';
			try {
				await cfPost(`${devicesUrl(env.ACCOUNT_ID)}/${device.id}/revoke`, env.API_TOKEN);
				revoked++;
				console.log(`Revoked device ${device.id} (user ${email})`);
			} catch (err) {
				revokeFailed++;
				console.error(`Failed to revoke device ${device.id}: ${(err as Error).message}`);
			}
		});
		if (skipped > 0) {
			console.warn(`Subrequest budget exhausted, skipped ${skipped} stale device(s) this run; they'll be re-evaluated next run.`);
		}
	}

	const { deleted: registrationsDeleted, failed: deleteFailed } = await deleteRevokedRegistrations(env, budget);

	console.log(
		`Revoke pass complete: devicesChecked=${devices.length}, revoked=${revoked}, revokeFailed=${revokeFailed}, ` +
			`registrationsDeleted=${registrationsDeleted}, deleteFailed=${deleteFailed}, budgetExhausted=${budget.truncated}`,
	);

	return { devicesChecked: devices.length, revoked, revokeFailed, registrationsDeleted, deleteFailed, budgetExhausted: budget.truncated };
}

/**
 * Deletes every registration currently in `revoked` status, account-wide. This is what actually
 * frees WARP from being able to silently reconnect after a revoke, and is safe to run every
 * scheduled invocation as a backstop even if nothing was revoked this run.
 */
export async function deleteRevokedRegistrations(env: Env, budget: SubrequestBudget = subrequestBudgetFor(env)): Promise<{ deleted: number; failed: number }> {
	const dryRun = env.DRY_RUN === 'true';
	const registrations = await cfPaginate<DeviceRegistration>(registrationsUrl(env.ACCOUNT_ID), env.API_TOKEN, { status: 'revoked' }, budget);

	let deleted = 0;
	let failed = 0;

	if (dryRun) {
		for (const reg of registrations) {
			console.log(`DRY RUN: would delete revoked registration ${reg.id} (user ${reg.user?.email ?? 'unknown'})`);
			deleted++;
		}
		return { deleted, failed };
	}

	const { skipped } = await processWithBudget(registrations, budget, async (reg) => {
		const email = reg.user?.email ?? 'unknown';
		try {
			await cfDelete(`${registrationsUrl(env.ACCOUNT_ID)}/${reg.id}`, env.API_TOKEN);
			deleted++;
			console.log(`Deleted revoked registration ${reg.id} (user ${email})`);
		} catch (err) {
			failed++;
			console.error(`Failed to delete registration ${reg.id}: ${(err as Error).message}`);
		}
	});
	if (skipped > 0) {
		console.warn(`Subrequest budget exhausted, skipped deleting ${skipped} revoked registration(s) this run; they'll be swept up next run.`);
	}
	return { deleted, failed };
}

/** Used by the admin UI to show the full device inventory, not just already-revoked ones. */
export async function listDevices(env: Env): Promise<PhysicalDevice[]> {
	return cfPaginate<PhysicalDevice>(devicesUrl(env.ACCOUNT_ID), env.API_TOKEN);
}

/** Used by the admin UI to list revoked-but-not-yet-deleted registrations for manual review. */
export async function listRevokedRegistrations(env: Env): Promise<DeviceRegistration[]> {
	return cfPaginate<DeviceRegistration>(registrationsUrl(env.ACCOUNT_ID), env.API_TOKEN, { status: 'revoked' });
}

/** Used by the admin UI's manual "Delete" button (on the revoked-registrations list). */
export async function deleteRegistrationById(env: Env, id: string): Promise<void> {
	await cfDelete(`${registrationsUrl(env.ACCOUNT_ID)}/${id}`, env.API_TOKEN);
}

/** Used by the admin UI's manual "Revoke" button on a stale device row. */
export async function revokeDeviceById(env: Env, id: string): Promise<void> {
	await cfPost(`${devicesUrl(env.ACCOUNT_ID)}/${id}/revoke`, env.API_TOKEN);
}

/**
 * Used by the admin UI's manual "Delete" button on a stale device row. Deletes every
 * registration tied to that physical device, regardless of status, so an admin can force a full
 * cleanup without waiting for the scheduled revoked-registration sweep.
 */
export async function deleteRegistrationsForDevice(env: Env, deviceId: string): Promise<{ deleted: number; failed: number }> {
	const registrations = await cfPaginate<DeviceRegistration>(registrationsUrl(env.ACCOUNT_ID), env.API_TOKEN, { device_id: deviceId });

	let deleted = 0;
	let failed = 0;
	await Promise.all(
		registrations.map(async (reg) => {
			try {
				await cfDelete(`${registrationsUrl(env.ACCOUNT_ID)}/${reg.id}`, env.API_TOKEN);
				deleted++;
			} catch (err) {
				failed++;
				console.error(`Failed to delete registration ${reg.id} for device ${deviceId}: ${(err as Error).message}`);
			}
		}),
	);
	return { deleted, failed };
}
