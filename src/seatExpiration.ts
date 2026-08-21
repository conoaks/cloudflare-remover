import type { Env } from './env';
import { cfGet } from './cloudflareApi';

/**
 * Only the field we care about is typed; the real org config object has many more.
 * Cloudflare's `user_seat_expiration_inactive_time` is a Go duration string (e.g. "730h").
 */
interface AccessOrganization {
	user_seat_expiration_inactive_time?: string;
}

/** Cloudflare's documented minimum for this setting is one month, expressed as 730h. */
const HOURS_PER_MONTH = 730;

function orgUrl(accountId: string): string {
	return `https://api.cloudflare.com/client/v4/accounts/${accountId}/access/organizations`;
}

/**
 * Reads Cloudflare's native "remove inactive users from seats" setting
 * (Zero Trust > Settings > Admin Controls, `user_seat_expiration_inactive_time`), the org-wide
 * inactivity window that actually frees a seat. This Worker only reads it, to surface the current
 * value in the admin UI; it's configured directly in the Cloudflare dashboard.
 */
export async function getSeatExpiration(env: Env): Promise<string | undefined> {
	const response = await cfGet<AccessOrganization>(orgUrl(env.ACCOUNT_ID), env.API_TOKEN);
	return response.result.user_seat_expiration_inactive_time;
}

/** Renders Cloudflare's Go-duration string (e.g. "730h") as whole months when it divides evenly, otherwise as-is. */
export function formatSeatExpiration(value?: string): string {
	if (!value) return 'Not set';
	const match = /^(\d+)h$/.exec(value);
	if (!match) return value;
	const hours = parseInt(match[1], 10);
	if (hours % HOURS_PER_MONTH !== 0) return value;
	const months = hours / HOURS_PER_MONTH;
	return `${months} month${months === 1 ? '' : 's'}`;
}
