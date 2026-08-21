import { env, fetchMock, createExecutionContext } from 'cloudflare:test';
import { beforeAll, afterEach, describe, it, expect } from 'vitest';
import worker from '../src/index';

const REGISTRATIONS_PATH = '/client/v4/accounts/test-account/devices/registrations?per_page=100&status=revoked';
const DEVICES_PATH = '/client/v4/accounts/test-account/devices/physical-devices?per_page=100';
const ORG_PATH = '/client/v4/accounts/test-account/access/organizations';

function isDexPath(path: string): boolean {
	return path.startsWith('/client/v4/accounts/test-account/dex/warp-change-events');
}

beforeAll(() => {
	fetchMock.activate();
	fetchMock.disableNetConnect();
});

afterEach(() => fetchMock.assertNoPendingInterceptors());

/** Clears `wrangler.jsonc`'s `vars` out of the test env, see the same note in revokeAndCleanup.spec.ts. */
function baseEnv(overrides: Partial<typeof env> = {}) {
	return {
		...env,
		ACCOUNT_ID: 'test-account',
		API_TOKEN: 'token',
		ADMIN_TOKEN: 'secret',
		DRY_RUN: undefined,
		LAST_SEEN_FALLBACK: undefined,
		REVOKE_INACTIVE_DAYS: undefined,
		...overrides,
	} as typeof env;
}

function basicAuthHeader(password: string): string {
	return `Basic ${btoa(`admin:${password}`)}`;
}

/** GET '/' and POST '/run' both look up DEX toggle events using a real (non-fixed) `now`, so match by prefix. */
function mockDexEvents(events: unknown[] = []) {
	fetchMock
		.get('https://api.cloudflare.com')
		.intercept({ path: isDexPath, method: 'GET' })
		.reply(200, { success: true, result: events, result_info: { total_pages: 1 } });
}

/** GET '/' reads the seat-expiration setting to display it, every page load needs this mocked. */
function mockSeatExpiration(value?: string) {
	fetchMock
		.get('https://api.cloudflare.com')
		.intercept({ path: ORG_PATH, method: 'GET' })
		.reply(200, { success: true, result: value ? { user_seat_expiration_inactive_time: value } : {} });
}

describe('admin UI auth', () => {
	it('rejects requests with no Authorization header', async () => {
		const request = new Request('https://worker.example/');
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, baseEnv(), ctx);
		expect(response.status).toBe(401);
	});

	it('rejects requests with the wrong password', async () => {
		const request = new Request('https://worker.example/', { headers: { Authorization: basicAuthHeader('wrong') } });
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, baseEnv(), ctx);
		expect(response.status).toBe(401);
	});

	it('accepts requests with the correct password and escapes device fields', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: DEVICES_PATH, method: 'GET' })
			.reply(200, {
				success: true,
				result: [
					{
						id: 'device-12345',
						active_registrations: 1,
						last_seen_at: '2026-07-20T12:00:00.000Z',
						last_seen_user: { email: '<img src=x onerror=alert(2)>@example.com' },
					},
				],
			});
		mockDexEvents();
		mockSeatExpiration('730h');
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: REGISTRATIONS_PATH, method: 'GET' })
			.reply(200, {
				success: true,
				result: [{ id: 'reg-1', name: '<script>alert(1)</script>', user: { email: 'a@example.com' } }],
			});

		const request = new Request('https://worker.example/', { headers: { Authorization: basicAuthHeader('secret') } });
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, baseEnv(), ctx);
		const body = await response.text();

		expect(response.status).toBe(200);
		expect(body).not.toContain('<script>alert(1)</script>');
		expect(body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
		expect(body).not.toContain('<img src=x onerror=alert(2)>');
		expect(body).toContain('device-123...'); // no device.name, falls back to truncated id (10 chars)
		expect(body).toContain('3 days'); // default revoke threshold, no override set
		expect(body).toContain('Seat expiration');
		expect(body).toContain('1 month'); // 730h formatted
		expect(body).not.toContain('Seat expiration is not configured');
	});

	it('warns when the seat-expiration setting is unset', async () => {
		fetchMock.get('https://api.cloudflare.com').intercept({ path: DEVICES_PATH, method: 'GET' }).reply(200, { success: true, result: [] });
		mockDexEvents();
		mockSeatExpiration();
		fetchMock.get('https://api.cloudflare.com').intercept({ path: REGISTRATIONS_PATH, method: 'GET' }).reply(200, { success: true, result: [] });

		const request = new Request('https://worker.example/', { headers: { Authorization: basicAuthHeader('secret') } });
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, baseEnv(), ctx);
		const body = await response.text();

		expect(body).toContain('Seat expiration is not configured');
		expect(body).toContain('Not set');
	});

	it('shows the device name instead of its ID when available, and a Toggle off timestamp', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: DEVICES_PATH, method: 'GET' })
			.reply(200, {
				success: true,
				result: [
					{
						id: 'device-abcde12345',
						name: "Jacob's Laptop",
						active_registrations: 1,
						last_seen_at: '2026-07-20T12:00:00.000Z',
						last_seen_user: { email: 'a@example.com' },
					},
				],
			});
		mockDexEvents([{ device_id: 'device-abcde12345', toggle: 'off', timestamp: '2026-07-10T00:00:00.000Z' }]);
		mockSeatExpiration();
		fetchMock.get('https://api.cloudflare.com').intercept({ path: REGISTRATIONS_PATH, method: 'GET' }).reply(200, { success: true, result: [] });

		const request = new Request('https://worker.example/', { headers: { Authorization: basicAuthHeader('secret') } });
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, baseEnv(), ctx);
		const body = await response.text();

		expect(body).toContain("Jacob&#39;s Laptop");
		expect(body).not.toContain('device-abc...');
		expect(body).toContain('2026-07-10');
		expect(body).toContain('Stale');
		expect(body).toContain('/revoke/device-abcde12345');
		expect(body).toContain('/delete-device/device-abcde12345');
	});

	it('unlocks manual actions on a user\'s other devices once one of their devices is stale, but not for a different user', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: DEVICES_PATH, method: 'GET' })
			.reply(200, {
				success: true,
				result: [
					{ id: 'stale-device', active_registrations: 1, last_seen_user: { email: 'shared@example.com' } },
					{ id: 'no-toggle-sibling', active_registrations: 1, last_seen_user: { email: 'shared@example.com' } },
					{ id: 'other-user-device', active_registrations: 1, last_seen_user: { email: 'other@example.com' } },
				],
			});
		mockDexEvents([{ device_id: 'stale-device', toggle: 'off', timestamp: '2026-07-10T00:00:00.000Z' }]);
		mockSeatExpiration();
		fetchMock.get('https://api.cloudflare.com').intercept({ path: REGISTRATIONS_PATH, method: 'GET' }).reply(200, { success: true, result: [] });

		const request = new Request('https://worker.example/', { headers: { Authorization: basicAuthHeader('secret') } });
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, baseEnv(), ctx);
		const body = await response.text();

		expect(body).toContain('/revoke/stale-device');
		expect(body).toContain('/revoke/no-toggle-sibling');
		expect(body).toContain('/delete-device/no-toggle-sibling');
		expect(body).toContain('user has a stale/revoked device');
		expect(body).not.toContain('/revoke/other-user-device');
		expect(body).not.toContain('/delete-device/other-user-device');
	});

	it('shows a banner when a device is only actionable via a sibling, but not otherwise', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: DEVICES_PATH, method: 'GET' })
			.reply(200, {
				success: true,
				result: [
					{ id: 'stale-device', active_registrations: 1, last_seen_user: { email: 'shared@example.com' } },
					{ id: 'no-signal-sibling', active_registrations: 1, last_seen_user: { email: 'shared@example.com' } },
				],
			});
		mockDexEvents([{ device_id: 'stale-device', toggle: 'off', timestamp: '2026-07-10T00:00:00.000Z' }]);
		mockSeatExpiration();
		fetchMock.get('https://api.cloudflare.com').intercept({ path: REGISTRATIONS_PATH, method: 'GET' }).reply(200, { success: true, result: [] });

		const request = new Request('https://worker.example/', { headers: { Authorization: basicAuthHeader('secret') } });
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, baseEnv(), ctx);
		const body = await response.text();

		expect(body).toContain('1 device tied to a user who has another stale/revoked device');
	});

	it('flags devices that are stale via the last_seen_at fallback (no toggle data at all) with a banner and summary text', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: DEVICES_PATH, method: 'GET' })
			.reply(200, {
				success: true,
				result: [
					{
						id: 'long-abandoned',
						active_registrations: 1,
						last_seen_at: '2020-01-01T00:00:00.000Z',
						last_seen_user: { email: 'a@example.com' },
					},
				],
			});
		mockDexEvents([]);
		mockSeatExpiration();
		fetchMock.get('https://api.cloudflare.com').intercept({ path: REGISTRATIONS_PATH, method: 'GET' }).reply(200, { success: true, result: [] });

		const request = new Request('https://worker.example/', { headers: { Authorization: basicAuthHeader('secret') } });
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, baseEnv(), ctx);
		const body = await response.text();

		expect(body).toContain('1 device with no DEX toggle data is marked Stale by last_seen_at and will be revoked on the next run');
		expect(body).toContain('is stale by last-seen and due for revoke on the next run');
		expect(body).toContain('/revoke/long-abandoned');
	});

	it('shows no stale-by-last-seen flags when LAST_SEEN_FALLBACK is false, and says so on the setting card', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: DEVICES_PATH, method: 'GET' })
			.reply(200, {
				success: true,
				result: [
					{
						id: 'long-abandoned',
						active_registrations: 1,
						last_seen_at: '2020-01-01T00:00:00.000Z',
						last_seen_user: { email: 'a@example.com' },
					},
				],
			});
		mockDexEvents([]);
		mockSeatExpiration();
		fetchMock.get('https://api.cloudflare.com').intercept({ path: REGISTRATIONS_PATH, method: 'GET' }).reply(200, { success: true, result: [] });

		const request = new Request('https://worker.example/', { headers: { Authorization: basicAuthHeader('secret') } });
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, baseEnv({ LAST_SEEN_FALLBACK: 'false' }), ctx);
		const body = await response.text();

		expect(body).toContain('Last-seen fallback');
		expect(body).toContain('Disabled');
		expect(body).toContain('never auto-revoked while the last-seen fallback is disabled');
		expect(body).not.toContain('marked Stale by last_seen_at and will be revoked on the next run');
		expect(body).not.toContain('is stale by last-seen and due for revoke on the next run');
		// Not Stale and no stale/revoked sibling, so no manual action unlocks either.
		expect(body).not.toContain('/revoke/long-abandoned');
	});

	it('shows the last-seen fallback as enabled by default', async () => {
		fetchMock.get('https://api.cloudflare.com').intercept({ path: DEVICES_PATH, method: 'GET' }).reply(200, { success: true, result: [] });
		mockDexEvents();
		mockSeatExpiration();
		fetchMock.get('https://api.cloudflare.com').intercept({ path: REGISTRATIONS_PATH, method: 'GET' }).reply(200, { success: true, result: [] });

		const request = new Request('https://worker.example/', { headers: { Authorization: basicAuthHeader('secret') } });
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, baseEnv(), ctx);
		const body = await response.text();

		expect(body).toContain('Last-seen fallback');
		expect(body).toContain('Enabled');
	});

	it('warns that runs change nothing while DRY_RUN is true, and does not when it is off', async () => {
		for (const dryRun of ['true', undefined]) {
			fetchMock.get('https://api.cloudflare.com').intercept({ path: DEVICES_PATH, method: 'GET' }).reply(200, { success: true, result: [] });
			mockDexEvents();
			mockSeatExpiration();
			fetchMock.get('https://api.cloudflare.com').intercept({ path: REGISTRATIONS_PATH, method: 'GET' }).reply(200, { success: true, result: [] });

			const request = new Request('https://worker.example/', { headers: { Authorization: basicAuthHeader('secret') } });
			const ctx = createExecutionContext();
			const response = await worker.fetch(request, baseEnv({ DRY_RUN: dryRun }), ctx);
			const body = await response.text();

			expect(body.includes('Dry run is ON')).toBe(dryRun === 'true');
		}
	});

	it('shows a budget-exhausted banner only when both ran and budgetExhausted params are set', async () => {
		fetchMock.get('https://api.cloudflare.com').intercept({ path: DEVICES_PATH, method: 'GET' }).reply(200, { success: true, result: [] });
		mockDexEvents();
		mockSeatExpiration();
		fetchMock.get('https://api.cloudflare.com').intercept({ path: REGISTRATIONS_PATH, method: 'GET' }).reply(200, { success: true, result: [] });

		const request = new Request('https://worker.example/?ran=2026-07-28T00%3A00%3A00.000Z&budgetExhausted=true', {
			headers: { Authorization: basicAuthHeader('secret') },
		});
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, baseEnv(), ctx);
		const body = await response.text();

		expect(body).toContain('hit its subrequest budget and stopped early');
	});

	it('does not show the budget-exhausted banner on a plain page load', async () => {
		fetchMock.get('https://api.cloudflare.com').intercept({ path: DEVICES_PATH, method: 'GET' }).reply(200, { success: true, result: [] });
		mockDexEvents();
		mockSeatExpiration();
		fetchMock.get('https://api.cloudflare.com').intercept({ path: REGISTRATIONS_PATH, method: 'GET' }).reply(200, { success: true, result: [] });

		const request = new Request('https://worker.example/', { headers: { Authorization: basicAuthHeader('secret') } });
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, baseEnv(), ctx);
		const body = await response.text();

		expect(body).not.toContain('hit its subrequest budget and stopped early');
	});
});

describe('/run endpoint', () => {
	it('rejects unauthenticated requests', async () => {
		const request = new Request('https://worker.example/run', { method: 'POST' });
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, baseEnv(), ctx);
		expect(response.status).toBe(401);
	});

	it('returns a JSON run summary for non-browser callers', async () => {
		fetchMock.get('https://api.cloudflare.com').intercept({ path: DEVICES_PATH, method: 'GET' }).reply(200, { success: true, result: [] });
		mockDexEvents();
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: REGISTRATIONS_PATH, method: 'GET' })
			.reply(200, { success: true, result: [] });

		const request = new Request('https://worker.example/run', { method: 'POST', headers: { Authorization: basicAuthHeader('secret') } });
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, baseEnv(), ctx);
		const summary = (await response.json()) as { revokeCleanup: { devicesChecked: number } };

		expect(response.status).toBe(200);
		expect(summary.revokeCleanup.devicesChecked).toBe(0);
	});

	it('redirects back to the dashboard for browser form submissions', async () => {
		fetchMock.get('https://api.cloudflare.com').intercept({ path: DEVICES_PATH, method: 'GET' }).reply(200, { success: true, result: [] });
		mockDexEvents();
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: REGISTRATIONS_PATH, method: 'GET' })
			.reply(200, { success: true, result: [] });

		const request = new Request('https://worker.example/run', {
			method: 'POST',
			headers: { Authorization: basicAuthHeader('secret'), Accept: 'text/html' },
			redirect: 'manual',
		});
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, baseEnv(), ctx);

		expect(response.status).toBe(303);
		expect(response.headers.get('Location')).toContain('/?ran=');
	});
});

describe('manual device actions', () => {
	it('rejects unauthenticated revoke/delete-device requests', async () => {
		const revokeReq = new Request('https://worker.example/revoke/dev-1', { method: 'POST' });
		const deleteReq = new Request('https://worker.example/delete-device/dev-1', { method: 'POST' });
		const ctx = createExecutionContext();

		expect((await worker.fetch(revokeReq, baseEnv(), ctx)).status).toBe(401);
		expect((await worker.fetch(deleteReq, baseEnv(), ctx)).status).toBe(401);
	});

	it('revokes a single device and redirects back to the dashboard', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: '/client/v4/accounts/test-account/devices/physical-devices/dev-1/revoke', method: 'POST' })
			.reply(200, { success: true, result: {} });

		const request = new Request('https://worker.example/revoke/dev-1', {
			method: 'POST',
			headers: { Authorization: basicAuthHeader('secret') },
			redirect: 'manual',
		});
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, baseEnv(), ctx);

		expect(response.status).toBe(303);
		expect(response.headers.get('Location')).toBe('https://worker.example/');
	});

	it('deletes every registration for a device and redirects back to the dashboard', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: '/client/v4/accounts/test-account/devices/registrations?per_page=100&device_id=dev-1', method: 'GET' })
			.reply(200, { success: true, result: [{ id: 'reg-1', user: { email: 'a@example.com' } }] });
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: '/client/v4/accounts/test-account/devices/registrations/reg-1', method: 'DELETE' })
			.reply(200, { success: true, result: {} });

		const request = new Request('https://worker.example/delete-device/dev-1', {
			method: 'POST',
			headers: { Authorization: basicAuthHeader('secret') },
			redirect: 'manual',
		});
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, baseEnv(), ctx);

		expect(response.status).toBe(303);
		expect(response.headers.get('Location')).toBe('https://worker.example/');
	});
});
