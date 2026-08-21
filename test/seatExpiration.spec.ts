import { env, fetchMock } from 'cloudflare:test';
import { beforeAll, afterEach, describe, it, expect } from 'vitest';
import { getSeatExpiration, formatSeatExpiration } from '../src/seatExpiration';

const ORG_PATH = '/client/v4/accounts/test-account/access/organizations';

beforeAll(() => {
	fetchMock.activate();
	fetchMock.disableNetConnect();
});

afterEach(() => fetchMock.assertNoPendingInterceptors());

function baseEnv(overrides: Partial<typeof env> = {}) {
	return { ...env, ACCOUNT_ID: 'test-account', API_TOKEN: 'token', ...overrides } as typeof env;
}

describe('getSeatExpiration', () => {
	it('returns the current org setting', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: ORG_PATH, method: 'GET' })
			.reply(200, { success: true, result: { user_seat_expiration_inactive_time: '730h' } });

		const result = await getSeatExpiration(baseEnv());

		expect(result).toBe('730h');
	});

	it('returns undefined when the setting is unset', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: ORG_PATH, method: 'GET' })
			.reply(200, { success: true, result: {} });

		const result = await getSeatExpiration(baseEnv());

		expect(result).toBeUndefined();
	});

	it('propagates a failed lookup', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: ORG_PATH, method: 'GET' })
			.reply(403, { success: false, errors: [{ code: 10000, message: 'Authentication error' }] });

		await expect(getSeatExpiration(baseEnv())).rejects.toThrow(/failed \(403\)/);
	});
});

describe('formatSeatExpiration', () => {
	it('renders a whole-month value in months', () => {
		expect(formatSeatExpiration('730h')).toBe('1 month');
		expect(formatSeatExpiration('1460h')).toBe('2 months');
	});

	it('falls back to the raw value when it does not divide evenly into months', () => {
		expect(formatSeatExpiration('500h')).toBe('500h');
	});

	it('falls back to the raw value for a non-hour duration string', () => {
		expect(formatSeatExpiration('30m')).toBe('30m');
	});

	it('shows "Not set" when undefined', () => {
		expect(formatSeatExpiration(undefined)).toBe('Not set');
	});
});
