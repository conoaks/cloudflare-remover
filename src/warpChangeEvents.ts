import type { Env } from './env';
import { cfPaginateByPage } from './cloudflareApi';
import type { SubrequestBudget } from './subrequestBudget';

export interface DeviceToggleState {
	toggle: 'on' | 'off';
	timestamp: string;
}

interface WarpToggleEvent {
	device_id?: unknown;
	toggle?: unknown;
	timestamp?: unknown;
}

function warpChangeEventsUrl(accountId: string): string {
	return `https://api.cloudflare.com/client/v4/accounts/${accountId}/dex/warp-change-events`;
}

/**
 * Cloudflare's success:true only confirms the request succeeded, not that each record is
 * well-formed. Since a bad device_id/toggle/timestamp would otherwise corrupt the staleness map
 * silently, every event is validated before being trusted.
 */
function isValidToggleEvent(event: WarpToggleEvent): event is { device_id: string; toggle: 'on' | 'off'; timestamp: string } {
	if (typeof event.device_id !== 'string' || event.device_id.length === 0) return false;
	if (event.toggle !== 'on' && event.toggle !== 'off') return false;
	if (typeof event.timestamp !== 'string' || isNaN(new Date(event.timestamp).getTime())) return false;
	return true;
}

/**
 * Cloudflare caps this endpoint's range at 7 days, so this always looks back exactly 7 days from
 * `now`. Events come back newest-first (`sort_order=DESC`), so the first event seen for a given
 * device in the stream is that device's most recent toggle, no timestamp comparison needed.
 *
 * A device that toggled off more than 7 days before `now` and never toggled back on will have no
 * entry here at all. That's fine as long as this is queried at least once every 7 days (the
 * scheduled cron runs daily): the off-event itself is caught well within the window on every run
 * between when it happens and when it would otherwise age out, so it's always seen and acted on
 * long before the 7-day cap could hide it.
 */
export async function fetchLatestTogglePerDevice(
	env: Env,
	now: Date = new Date(),
	budget?: SubrequestBudget,
): Promise<Map<string, DeviceToggleState>> {
	const to = now.toISOString();
	const from = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();

	const events = await cfPaginateByPage<WarpToggleEvent>(
		warpChangeEventsUrl(env.ACCOUNT_ID),
		env.API_TOKEN,
		{ from, to, type: 'toggle', sort_order: 'DESC' },
		budget,
	);

	const latest = new Map<string, DeviceToggleState>();
	let invalid = 0;
	for (const event of events) {
		if (!isValidToggleEvent(event)) {
			invalid++;
			continue;
		}
		if (latest.has(event.device_id)) continue;
		latest.set(event.device_id, { toggle: event.toggle, timestamp: event.timestamp });
	}
	if (invalid > 0) {
		console.warn(`Ignored ${invalid} malformed warp-change-events record(s) out of ${events.length}.`);
	}
	return latest;
}

/** A device is stale once its most recent toggle is "off" and that happened before `staleBefore`. */
export function isStaleByToggle(toggle: DeviceToggleState | undefined, staleBefore: Date): boolean {
	if (!toggle || toggle.toggle !== 'off') return false;
	const toggledOffAt = new Date(toggle.timestamp);
	return !isNaN(toggledOffAt.getTime()) && toggledOffAt < staleBefore;
}
