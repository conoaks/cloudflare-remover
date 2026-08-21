import { fetchMock } from 'cloudflare:test';
import { beforeAll, afterEach, describe, it, expect } from 'vitest';
import { cfPaginate, cfPaginateByPage } from '../src/cloudflareApi';
import { SubrequestBudget } from '../src/subrequestBudget';

beforeAll(() => {
	fetchMock.activate();
	fetchMock.disableNetConnect();
});

afterEach(() => fetchMock.assertNoPendingInterceptors());

describe('cfPaginate with a budget', () => {
	it('stops early and returns partial results (without throwing) once the budget is spent, instead of walking every cursor page', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: '/client/v4/accounts/acct/things?per_page=100', method: 'GET' })
			.reply(200, { success: true, result: [{ id: 'a' }], result_info: { cursor: 'next-page' } });
		// No interceptor registered for the second page: if the budget didn't stop pagination,
		// this fetch would hit disableNetConnect() and throw, failing the test.

		const budget = new SubrequestBudget(1);
		const result = await cfPaginate<{ id: string }>('https://api.cloudflare.com/client/v4/accounts/acct/things', 'token', {}, budget);

		expect(result).toEqual([{ id: 'a' }]);
		expect(budget.truncated).toBe(true);
	});

	it('walks every page normally when no budget is given', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: '/client/v4/accounts/acct/things?per_page=100', method: 'GET' })
			.reply(200, { success: true, result: [{ id: 'a' }], result_info: { cursor: 'next-page' } });
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: '/client/v4/accounts/acct/things?per_page=100&cursor=next-page', method: 'GET' })
			.reply(200, { success: true, result: [{ id: 'b' }], result_info: {} });

		const result = await cfPaginate<{ id: string }>('https://api.cloudflare.com/client/v4/accounts/acct/things', 'token');

		expect(result).toEqual([{ id: 'a' }, { id: 'b' }]);
	});
});

describe('cfPaginateByPage with a budget', () => {
	it('stops early once the budget is spent instead of walking every page', async () => {
		fetchMock
			.get('https://api.cloudflare.com')
			.intercept({ path: '/client/v4/accounts/acct/events?page=1&per_page=50', method: 'GET' })
			.reply(200, { success: true, result: [{ id: 'a' }], result_info: { total_pages: 5 } });

		const budget = new SubrequestBudget(1);
		const result = await cfPaginateByPage<{ id: string }>('https://api.cloudflare.com/client/v4/accounts/acct/events', 'token', {}, budget);

		expect(result).toEqual([{ id: 'a' }]);
		expect(budget.truncated).toBe(true);
	});
});
