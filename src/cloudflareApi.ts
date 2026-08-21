import type { SubrequestBudget } from './subrequestBudget';

export interface CfListResponse<T> {
	success: boolean;
	result: T[];
	result_info?: { cursor?: string; total_pages?: number };
	errors?: unknown[];
}

export interface CfResponse<T> {
	success: boolean;
	result: T;
	errors?: unknown[];
}

function authHeaders(apiToken: string): HeadersInit {
	return { Authorization: `Bearer ${apiToken}` };
}

async function parseAndCheck<T>(res: Response, url: string, method: string): Promise<CfResponse<T>> {
	const data = (await res.json()) as CfResponse<T>;
	if (!data.success) {
		throw new Error(`${method} ${url} failed (${res.status}): ${JSON.stringify(data.errors ?? 'unknown error')}`);
	}
	return data;
}

async function parseAndCheckList<T>(res: Response, url: string): Promise<CfListResponse<T>> {
	const data = (await res.json()) as CfListResponse<T>;
	if (!data.success) {
		throw new Error(`GET ${url} failed (${res.status}): ${JSON.stringify(data.errors ?? 'unknown error')}`);
	}
	if (!Array.isArray(data.result)) {
		throw new Error(`GET ${url} returned success but result was not an array: ${JSON.stringify(data.result)}`);
	}
	return data;
}

export async function cfGet<T>(url: string, apiToken: string): Promise<CfResponse<T>> {
	const res = await fetch(url, { headers: authHeaders(apiToken) });
	return parseAndCheck<T>(res, url, 'GET');
}

export async function cfPatch<T>(url: string, apiToken: string, body: unknown): Promise<CfResponse<T>> {
	const res = await fetch(url, {
		method: 'PATCH',
		headers: { ...authHeaders(apiToken), 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
	return parseAndCheck<T>(res, url, 'PATCH');
}

export async function cfPost<T>(url: string, apiToken: string): Promise<CfResponse<T>> {
	const res = await fetch(url, { method: 'POST', headers: authHeaders(apiToken) });
	return parseAndCheck<T>(res, url, 'POST');
}

export async function cfDelete<T>(url: string, apiToken: string): Promise<CfResponse<T>> {
	const res = await fetch(url, { method: 'DELETE', headers: authHeaders(apiToken) });
	return parseAndCheck<T>(res, url, 'DELETE');
}

/**
 * Walks Cloudflare's cursor-based pagination and returns every result. `per_page: 100` is the
 * server-enforced max for physical-devices/registrations, confirmed empirically: the OpenAPI
 * schema documents no ceiling, but a real account returns `400 {"code":2750,"message":"invalid
 * query parameter 'per_page': must be between 1 and 100"}` above it, unlike DEX's
 * warp-change-events (documented and enforced at 50).
 *
 * `budget`, if given, is checked before each page fetch; once it's spent, pagination stops and
 * returns whatever's been collected so far rather than throwing, see subrequestBudget.ts.
 */
export async function cfPaginate<T>(
	baseUrl: string,
	apiToken: string,
	extraParams: Record<string, string> = {},
	budget?: SubrequestBudget,
): Promise<T[]> {
	const all: T[] = [];
	let cursor = '';
	do {
		if (budget && !budget.tryConsume()) break;
		const params = new URLSearchParams({ per_page: '100', ...extraParams });
		if (cursor) params.set('cursor', cursor);
		const url = `${baseUrl}?${params.toString()}`;
		const res = await fetch(url, { headers: authHeaders(apiToken) });
		const data = await parseAndCheckList<T>(res, url);
		all.push(...(data.result ?? []));
		cursor = data.result_info?.cursor ?? '';
	} while (cursor);
	return all;
}

/** Walks Cloudflare's classic page-number pagination (used by e.g. the DEX APIs) and returns every result. See `cfPaginate` for `budget`. */
export async function cfPaginateByPage<T>(
	baseUrl: string,
	apiToken: string,
	extraParams: Record<string, string> = {},
	budget?: SubrequestBudget,
): Promise<T[]> {
	const all: T[] = [];
	let page = 1;
	for (;;) {
		if (budget && !budget.tryConsume()) break;
		const params = new URLSearchParams({ page: String(page), per_page: '50', ...extraParams });
		const url = `${baseUrl}?${params.toString()}`;
		const res = await fetch(url, { headers: authHeaders(apiToken) });
		const data = await parseAndCheckList<T>(res, url);
		const results = data.result ?? [];
		all.push(...results);
		const totalPages = data.result_info?.total_pages ?? 1;
		if (results.length === 0 || page >= totalPages) break;
		page++;
	}
	return all;
}
