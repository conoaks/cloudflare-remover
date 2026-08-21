import type { Env } from './env';

/**
 * Cloudflare enforces a hard per-invocation subrequest cap: 50 on the Workers Free plan, 10,000
 * on Paid (https://developers.cloudflare.com/workers/platform/limits/). Exceeding it mid-run
 * throws and aborts the invocation, which would leave things in an inconsistent (but not unsafe)
 * state. Rather than risk that, every subrequest-heavy loop in this Worker shares one of these
 * budgets for the run and stops cleanly once it's spent, instead of erroring.
 *
 * No resume/queue logic is needed for that to be safe: staleness is recomputed fresh from
 * Cloudflare's own API on every run rather than from any persisted state, so devices left
 * untouched because the budget ran out are simply picked up again on the next scheduled run.
 *
 * Both budgets leave headroom below the real hard cap for the run's other fixed-cost calls (the
 * seat-expiration GET/PATCH) and for Cloudflare's own note that redirect chains can count more
 * than one subrequest each.
 */
const FREE_PLAN_BUDGET = 45;
const PAID_PLAN_BUDGET = 9500;

export class SubrequestBudget {
	private remaining: number;
	used = 0;
	truncated = false;

	constructor(limit: number) {
		this.remaining = limit;
	}

	/** Reserves budget for one subrequest. Returns false (and marks the budget truncated) once spent. */
	tryConsume(): boolean {
		if (this.remaining <= 0) {
			this.truncated = true;
			return false;
		}
		this.remaining--;
		this.used++;
		return true;
	}
}

/** Defaults to the conservative Free-plan budget unless WORKER_PLAN=paid is explicitly set. */
export function subrequestBudgetFor(env: Env): SubrequestBudget {
	const limit = env.WORKER_PLAN === 'paid' ? PAID_PLAN_BUDGET : FREE_PLAN_BUDGET;
	return new SubrequestBudget(limit);
}
