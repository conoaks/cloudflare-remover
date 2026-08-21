import { env, fetchMock } from 'cloudflare:test';
import { beforeAll, afterEach, describe, it, expect } from 'vitest';
import { fetchLatestTogglePerDevice, isStaleByToggle } from '../src/warpChangeEvents';

beforeAll(() => {
	fetchMock.activate();
	fetchMock.disableNetConnect();
});

afterEach(() => fetchMock.assertNoPendingInterceptors());

function baseEnv(overrides: Partial<typeof env> = {}) {
	return { ...env, ACCOUNT_ID: 'test-account', API_TOKEN: 'token', ...overrides } as typeof env;
}

const NOW = new Date('2026-07-27T00:00:00.000Z');
const FROM = new Date(NOW.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
const TO = NOW.toISOString();
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000).toISOString();

const BASE_PARAMS = `from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&type=toggle&sort_order=DESC`;

describe('fetchLatestTogglePerDevice', () => {
	it('walks page-number pagination and keeps only the first (most recent) event per device', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: `/client/v4/accounts/test-account/dex/warp-change-events?page=1&per_page=50&${BASE_PARAMS}`, method: 'GET' })
			.reply(200, {
				success: true,
				result: [
					{ device_id: 'dev-1', toggle: 'off', timestamp: daysAgo(1) },
					{ device_id: 'dev-2', toggle: 'on', timestamp: daysAgo(2) },
				],
				result_info: { total_pages: 2 },
			});
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: `/client/v4/accounts/test-account/dex/warp-change-events?page=2&per_page=50&${BASE_PARAMS}`, method: 'GET' })
			.reply(200, {
				success: true,
				result: [
					// Older duplicate for dev-1, must not overwrite the newer event seen on page 1.
					{ device_id: 'dev-1', toggle: 'on', timestamp: daysAgo(6) },
					{ device_id: 'dev-3', toggle: 'off', timestamp: daysAgo(5) },
				],
				result_info: { total_pages: 2 },
			});

		const result = await fetchLatestTogglePerDevice(baseEnv(), NOW);

		expect(result.get('dev-1')).toEqual({ toggle: 'off', timestamp: daysAgo(1) });
		expect(result.get('dev-2')).toEqual({ toggle: 'on', timestamp: daysAgo(2) });
		expect(result.get('dev-3')).toEqual({ toggle: 'off', timestamp: daysAgo(5) });
	});

	it('ignores malformed records instead of trusting them', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: `/client/v4/accounts/test-account/dex/warp-change-events?page=1&per_page=50&${BASE_PARAMS}`, method: 'GET' })
			.reply(200, {
				success: true,
				result: [
					{ device_id: 'dev-1', toggle: 'off', timestamp: daysAgo(1) }, // valid
					{ device_id: '', toggle: 'off', timestamp: daysAgo(1) }, // empty device_id
					{ device_id: 'dev-2', toggle: 'off', timestamp: 'not-a-real-timestamp' }, // bad timestamp
					{ device_id: 'dev-3', toggle: 'sideways', timestamp: daysAgo(1) }, // bad toggle value
					{ device_id: 'dev-4', timestamp: daysAgo(1) }, // missing toggle entirely
				],
				result_info: { total_pages: 1 },
			});

		const result = await fetchLatestTogglePerDevice(baseEnv(), NOW);

		expect(result.size).toBe(1);
		expect(result.get('dev-1')).toEqual({ toggle: 'off', timestamp: daysAgo(1) });
	});

	it('throws (rather than silently returning nothing useful) when result is not an array', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: `/client/v4/accounts/test-account/dex/warp-change-events?page=1&per_page=50&${BASE_PARAMS}`, method: 'GET' })
			.reply(200, { success: true, result: { unexpected: 'shape' } });

		await expect(fetchLatestTogglePerDevice(baseEnv(), NOW)).rejects.toThrow(/result was not an array/);
	});
});

describe('isStaleByToggle', () => {
	const staleBefore = new Date(NOW.getTime() - 3 * 24 * 60 * 60 * 1000);

	it('is false when there is no toggle data', () => {
		expect(isStaleByToggle(undefined, staleBefore)).toBe(false);
	});

	it('is false when the most recent toggle is on', () => {
		expect(isStaleByToggle({ toggle: 'on', timestamp: daysAgo(10) }, staleBefore)).toBe(false);
	});

	it('is false when toggled off but not yet past the threshold', () => {
		expect(isStaleByToggle({ toggle: 'off', timestamp: daysAgo(1) }, staleBefore)).toBe(false);
	});

	it('is true when toggled off longer ago than the threshold', () => {
		expect(isStaleByToggle({ toggle: 'off', timestamp: daysAgo(5) }, staleBefore)).toBe(true);
	});
});
