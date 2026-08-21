import { env, fetchMock } from 'cloudflare:test';
import { beforeAll, afterEach, describe, it, expect } from 'vitest';
import {
	revokeAndCleanupStaleDevices,
	deleteRevokedRegistrations,
	revokeDeviceById,
	deleteRegistrationsForDevice,
} from '../src/revokeAndCleanup';
import { SubrequestBudget } from '../src/subrequestBudget';

const DEVICES_PATH = '/client/v4/accounts/test-account/devices/physical-devices?per_page=100';
const REGISTRATIONS_PATH = '/client/v4/accounts/test-account/devices/registrations?per_page=100&status=revoked';

beforeAll(() => {
	fetchMock.activate();
	fetchMock.disableNetConnect();
});

afterEach(() => fetchMock.assertNoPendingInterceptors());

/**
 * `vitest.config.mts` points the pool at `wrangler.jsonc`, so that file's `vars` (DRY_RUN=true and
 * friends) land in `env` here. They're cleared explicitly so each test states the config it
 * exercises rather than silently inheriting the deployment's defaults; otherwise flipping a
 * shipped default would quietly rewrite what the suite tests.
 */
function baseEnv(overrides: Partial<typeof env> = {}) {
	return {
		...env,
		ACCOUNT_ID: 'test-account',
		API_TOKEN: 'token',
		DRY_RUN: undefined,
		LAST_SEEN_FALLBACK: undefined,
		REVOKE_INACTIVE_DAYS: undefined,
		...overrides,
	} as typeof env;
}

const NOW = new Date('2026-07-24T00:00:00.000Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000).toISOString();

const DEX_FROM = new Date(NOW.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
const DEX_TO = NOW.toISOString();
const DEX_PATH =
	`/client/v4/accounts/test-account/dex/warp-change-events?page=1&per_page=50` +
	`&from=${encodeURIComponent(DEX_FROM)}&to=${encodeURIComponent(DEX_TO)}&type=toggle&sort_order=DESC`;

function mockToggleEvents(events: Array<{ device_id: string; toggle: 'on' | 'off'; timestamp: string }>) {
	fetchMock
		.get('https://api.cloudflare.com')
		.intercept({ path: DEX_PATH, method: 'GET' })
		.reply(200, { success: true, result: events, result_info: { total_pages: 1 } });
}

describe('revokeAndCleanupStaleDevices', () => {
	it('revokes only active devices whose most recent toggle is off past the threshold, and deletes revoked registrations', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: DEVICES_PATH, method: 'GET' })
			.reply(200, {
				success: true,
				result: [
					{ id: 'stale-active', active_registrations: 1, last_seen_at: daysAgo(0), last_seen_user: { email: 'a@example.com' } },
					{ id: 'recent-active', active_registrations: 1, last_seen_at: daysAgo(0), last_seen_user: { email: 'b@example.com' } },
					{ id: 'no-toggle-data', active_registrations: 1, last_seen_at: daysAgo(0), last_seen_user: { email: 'c@example.com' } },
					{ id: 'stale-inactive', active_registrations: 0, last_seen_at: daysAgo(0), last_seen_user: { email: 'd@example.com' } },
				],
			});
		mockToggleEvents([
			{ device_id: 'stale-active', toggle: 'off', timestamp: daysAgo(10) },
			{ device_id: 'recent-active', toggle: 'off', timestamp: daysAgo(1) },
			// no-toggle-data and stale-inactive intentionally have no events in the last 7 days
		]);
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: '/client/v4/accounts/test-account/devices/physical-devices/stale-active/revoke', method: 'POST' })
			.reply(200, { success: true, result: {} });
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: REGISTRATIONS_PATH, method: 'GET' })
			.reply(200, { success: true, result: [{ id: 'reg-1', user: { email: 'a@example.com' } }] });
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: '/client/v4/accounts/test-account/devices/registrations/reg-1', method: 'DELETE' })
			.reply(200, { success: true, result: {} });

		const result = await revokeAndCleanupStaleDevices(baseEnv({ REVOKE_INACTIVE_DAYS: '3' }), NOW);

		expect(result.devicesChecked).toBe(4);
		expect(result.revoked).toBe(1);
		expect(result.revokeFailed).toBe(0);
		expect(result.registrationsDeleted).toBe(1);
		expect(result.deleteFailed).toBe(0);
	});

	it('does not call revoke or delete in dry-run mode', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: DEVICES_PATH, method: 'GET' })
			.reply(200, {
				success: true,
				result: [{ id: 'stale-active', active_registrations: 1, last_seen_at: daysAgo(0), last_seen_user: { email: 'a@example.com' } }],
			});
		mockToggleEvents([{ device_id: 'stale-active', toggle: 'off', timestamp: daysAgo(10) }]);
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: REGISTRATIONS_PATH, method: 'GET' })
			.reply(200, { success: true, result: [{ id: 'reg-1', user: { email: 'a@example.com' } }] });

		const result = await revokeAndCleanupStaleDevices(baseEnv({ REVOKE_INACTIVE_DAYS: '3', DRY_RUN: 'true' }), NOW);

		// Counts still reflect what *would* happen, but no revoke/delete interceptors were
		// registered above, so a call to either would fail assertNoPendingInterceptors/net-connect.
		expect(result.revoked).toBe(1);
		expect(result.registrationsDeleted).toBe(1);
	});

	it('revokes nothing when the DEX toggle-event lookup fails, but still sweeps revoked registrations', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: DEVICES_PATH, method: 'GET' })
			.reply(200, {
				success: true,
				result: [{ id: 'stale-active', active_registrations: 1, last_seen_at: daysAgo(0), last_seen_user: { email: 'a@example.com' } }],
			});
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: DEX_PATH, method: 'GET' })
			.reply(403, { success: false, errors: [{ message: 'not authorized' }] });
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: REGISTRATIONS_PATH, method: 'GET' })
			.reply(200, { success: true, result: [] });

		const result = await revokeAndCleanupStaleDevices(baseEnv({ REVOKE_INACTIVE_DAYS: '3' }), NOW);

		expect(result.revoked).toBe(0);
		expect(result.revokeFailed).toBe(0);
	});

	it('falls back to last_seen_at for devices with no DEX toggle data at all, without touching ones with a recent last_seen_at', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: DEVICES_PATH, method: 'GET' })
			.reply(200, {
				success: true,
				result: [
					// No toggle event ever recorded for either, so last_seen_at is the only signal available.
					{ id: 'long-abandoned', active_registrations: 1, last_seen_at: daysAgo(400), last_seen_user: { email: 'a@example.com' } },
					{ id: 'still-connecting', active_registrations: 1, last_seen_at: daysAgo(0), last_seen_user: { email: 'b@example.com' } },
				],
			});
			mockToggleEvents([]);
			fetchMock
				.get('https://api.cloudflare.com')
				.intercept({ path: '/client/v4/accounts/test-account/devices/physical-devices/long-abandoned/revoke', method: 'POST' })
				.reply(200, { success: true, result: {} });
			fetchMock
				.get('https://api.cloudflare.com')
				.intercept({ path: REGISTRATIONS_PATH, method: 'GET' })
				.reply(200, { success: true, result: [] });

		const result = await revokeAndCleanupStaleDevices(baseEnv({ REVOKE_INACTIVE_DAYS: '3' }), NOW);

		expect(result.revoked).toBe(1);
		expect(result.revokeFailed).toBe(0);
	});

	it('never revokes on last_seen_at alone when LAST_SEEN_FALLBACK is false, only on an actual toggle-off', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: DEVICES_PATH, method: 'GET' })
			.reply(200, {
				success: true,
				result: [
					// No toggle data at all, and last_seen_at older than any threshold: revoked with the
					// fallback on, untouched with it off.
					{ id: 'long-abandoned', active_registrations: 1, last_seen_at: daysAgo(400), last_seen_user: { email: 'a@example.com' } },
					// Actively toggled off past the threshold, still revoked either way.
					{ id: 'toggled-off', active_registrations: 1, last_seen_at: daysAgo(0), last_seen_user: { email: 'b@example.com' } },
				],
			});
		mockToggleEvents([{ device_id: 'toggled-off', toggle: 'off', timestamp: daysAgo(10) }]);
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: '/client/v4/accounts/test-account/devices/physical-devices/toggled-off/revoke', method: 'POST' })
			.reply(200, { success: true, result: {} });
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: REGISTRATIONS_PATH, method: 'GET' })
			.reply(200, { success: true, result: [] });

		// No interceptor is registered for long-abandoned's revoke, so revoking it would fail
		// disableNetConnect, proving the fallback is off rather than just uncounted.
		const result = await revokeAndCleanupStaleDevices(baseEnv({ REVOKE_INACTIVE_DAYS: '3', LAST_SEEN_FALLBACK: 'false' }), NOW);

		expect(result.revoked).toBe(1);
		expect(result.revokeFailed).toBe(0);
	});

	it('keeps the last_seen_at fallback enabled for any LAST_SEEN_FALLBACK value other than "false"', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: DEVICES_PATH, method: 'GET' })
			.reply(200, {
				success: true,
				result: [{ id: 'long-abandoned', active_registrations: 1, last_seen_at: daysAgo(400), last_seen_user: { email: 'a@example.com' } }],
			});
		mockToggleEvents([]);
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: '/client/v4/accounts/test-account/devices/physical-devices/long-abandoned/revoke', method: 'POST' })
			.reply(200, { success: true, result: {} });
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: REGISTRATIONS_PATH, method: 'GET' })
			.reply(200, { success: true, result: [] });

		const result = await revokeAndCleanupStaleDevices(baseEnv({ REVOKE_INACTIVE_DAYS: '3', LAST_SEEN_FALLBACK: 'true' }), NOW);

		expect(result.revoked).toBe(1);
	});

	it('stops gracefully (without throwing) once the subrequest budget is spent, leaving the rest for next run', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: DEVICES_PATH, method: 'GET' })
			.reply(200, {
				success: true,
				result: [{ id: 'long-abandoned', active_registrations: 1, last_seen_at: daysAgo(400), last_seen_user: { email: 'a@example.com' } }],
			});
		// Budget is spent entirely by the devices fetch above, so no DEX, revoke, or registrations
		// interceptors are registered, and afterEach's assertNoPendingInterceptors would fail if
		// any of those were called anyway, proving they're skipped rather than erroring.
		const budget = new SubrequestBudget(1);

		const result = await revokeAndCleanupStaleDevices(baseEnv({ REVOKE_INACTIVE_DAYS: '3' }), NOW, budget);

		expect(result.devicesChecked).toBe(1);
		expect(result.revoked).toBe(0);
		expect(result.revokeFailed).toBe(0);
		expect(result.registrationsDeleted).toBe(0);
		expect(result.budgetExhausted).toBe(true);
	});

	it('dry-run mode ignores the budget for the (no-op) revoke/delete decisions, even once it is fully spent', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: DEVICES_PATH, method: 'GET' })
			.reply(200, {
				success: true,
				result: [{ id: 'long-abandoned', active_registrations: 1, last_seen_at: daysAgo(400), last_seen_user: { email: 'a@example.com' } }],
			});
		const budget = new SubrequestBudget(1); // spent entirely by the devices fetch above

		const result = await revokeAndCleanupStaleDevices(baseEnv({ REVOKE_INACTIVE_DAYS: '3', DRY_RUN: 'true' }), NOW, budget);

		// Dry run never calls fetch for the revoke/delete decisions, so it isn't budget-gated,
		// counts still reflect what *would* happen even though the budget is already exhausted.
		expect(result.revoked).toBe(1);
	});
});

describe('deleteRevokedRegistrations', () => {
	it('sweeps all revoked registrations account-wide', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: REGISTRATIONS_PATH, method: 'GET' })
			.reply(200, {
				success: true,
				result: [
					{ id: 'reg-1', user: { email: 'a@example.com' } },
					{ id: 'reg-2', user: { email: 'b@example.com' } },
				],
			});
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: '/client/v4/accounts/test-account/devices/registrations/reg-1', method: 'DELETE' })
			.reply(200, { success: true, result: {} });
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: '/client/v4/accounts/test-account/devices/registrations/reg-2', method: 'DELETE' })
			.reply(200, { success: true, result: {} });

		const result = await deleteRevokedRegistrations(baseEnv());

		expect(result.deleted).toBe(2);
		expect(result.failed).toBe(0);
	});
});

describe('revokeDeviceById', () => {
	it('POSTs to the revoke endpoint for the given device', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: '/client/v4/accounts/test-account/devices/physical-devices/dev-1/revoke', method: 'POST' })
			.reply(200, { success: true, result: {} });

		await revokeDeviceById(baseEnv(), 'dev-1');
	});
});

describe('deleteRegistrationsForDevice', () => {
	it('deletes every registration tied to the device, regardless of status', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: '/client/v4/accounts/test-account/devices/registrations?per_page=100&device_id=dev-1', method: 'GET' })
			.reply(200, {
				success: true,
				result: [
					{ id: 'reg-1', user: { email: 'a@example.com' } },
					{ id: 'reg-2', user: { email: 'a@example.com' } },
				],
			});
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: '/client/v4/accounts/test-account/devices/registrations/reg-1', method: 'DELETE' })
			.reply(200, { success: true, result: {} });
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: '/client/v4/accounts/test-account/devices/registrations/reg-2', method: 'DELETE' })
			.reply(200, { success: true, result: {} });

		const result = await deleteRegistrationsForDevice(baseEnv(), 'dev-1');

		expect(result.deleted).toBe(2);
		expect(result.failed).toBe(0);
	});
});
