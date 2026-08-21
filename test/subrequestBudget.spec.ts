import { env } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { SubrequestBudget, subrequestBudgetFor } from '../src/subrequestBudget';

function baseEnv(overrides: Partial<typeof env> = {}) {
	return { ...env, ACCOUNT_ID: 'test-account', API_TOKEN: 'token', ...overrides } as typeof env;
}

describe('SubrequestBudget', () => {
	it('allows consumption up to the limit, then reports exhausted and marks itself truncated', () => {
		const budget = new SubrequestBudget(2);

		expect(budget.tryConsume()).toBe(true);
		expect(budget.tryConsume()).toBe(true);
		expect(budget.truncated).toBe(false);

		expect(budget.tryConsume()).toBe(false);
		expect(budget.truncated).toBe(true);
		expect(budget.used).toBe(2);
	});

	it('starts untruncated with used=0', () => {
		const budget = new SubrequestBudget(5);
		expect(budget.truncated).toBe(false);
		expect(budget.used).toBe(0);
	});
});

describe('subrequestBudgetFor', () => {
	it('defaults to the conservative free-plan budget when WORKER_PLAN is unset', () => {
		const budget = subrequestBudgetFor(baseEnv());
		for (let i = 0; i < 45; i++) expect(budget.tryConsume()).toBe(true);
		expect(budget.tryConsume()).toBe(false);
	});

	it('uses the larger paid-plan budget when WORKER_PLAN=paid', () => {
		const budget = subrequestBudgetFor(baseEnv({ WORKER_PLAN: 'paid' }));
		for (let i = 0; i < 45; i++) expect(budget.tryConsume()).toBe(true);
		expect(budget.tryConsume()).toBe(true); // still well under the paid budget
	});
});
