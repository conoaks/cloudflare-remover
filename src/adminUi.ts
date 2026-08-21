import type { Env } from './env';
import {
	deleteRegistrationById,
	deleteRegistrationsForDevice,
	revokeDeviceById,
	listRevokedRegistrations,
	listDevices,
	stalenessPolicy,
	revokeThresholdDays,
	isStaleDevice,
	type DeviceRegistration,
	type PhysicalDevice,
	type StalenessPolicy,
} from './revokeAndCleanup';
import { fetchLatestTogglePerDevice, type DeviceToggleState } from './warpChangeEvents';
import { getSeatExpiration, formatSeatExpiration } from './seatExpiration';
import { runScheduledTasks } from './runTasks';

/**
 * HTTP Basic Auth so the page still works by just navigating to it in a browser (the browser
 * caches the credential after the first prompt), unlike a bearer-header check. This is a
 * baseline guard, put the route behind Cloudflare Access for real production protection (see
 * README).
 */
function isAuthorized(request: Request, env: Env): boolean {
	const auth = request.headers.get('Authorization') ?? '';
	if (!auth.startsWith('Basic ')) return false;
	let decoded: string;
	try {
		decoded = atob(auth.slice('Basic '.length));
	} catch {
		return false;
	}
	const separatorIndex = decoded.indexOf(':');
	const password = separatorIndex === -1 ? decoded : decoded.slice(separatorIndex + 1);
	return password.length > 0 && password === env.ADMIN_TOKEN;
}

function unauthorizedResponse(): Response {
	return new Response('Unauthorized', {
		status: 401,
		headers: { 'WWW-Authenticate': 'Basic realm="cf-zt-logoff admin"' },
	});
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

const currentRevokeDays = revokeThresholdDays;

function truncateId(id: string, length = 10): string {
	return id.length > length ? `${id.slice(0, length)}...` : id;
}

function formatDate(value?: string): string {
	if (!value) return 'Unknown';
	const date = new Date(value);
	if (isNaN(date.getTime())) return 'Unknown';
	return date.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
}

type BadgeTone = 'ok' | 'warn' | 'off' | 'muted';

function badge(label: string, tone: BadgeTone): string {
	return `<span class="badge badge-${tone}">${escapeHtml(label)}</span>`;
}

function deviceStatus(device: PhysicalDevice, toggle: DeviceToggleState | undefined, policy: StalenessPolicy): { label: string; tone: BadgeTone } {
	const isActive = (device.active_registrations ?? 0) > 0;
	if (!isActive) return { label: 'Revoked', tone: 'off' };
	if (toggle?.toggle === 'on') return { label: 'Active', tone: 'ok' };
	if (isStaleDevice(device, toggle, policy)) return { label: 'Stale', tone: 'warn' };
	return toggle ? { label: 'Idle', tone: 'muted' } : { label: 'Unknown', tone: 'muted' };
}

/** Shows the device's most recent DEX WARP toggle state, if any in the last 7 days. */
function toggleOffDisplay(toggle: DeviceToggleState | undefined): string {
	if (!toggle) return 'No data (7d)';
	if (toggle.toggle === 'on') return 'Connected';
	return `Off - ${formatDate(toggle.timestamp)}`;
}

const PAGE_STYLE = `
	:root {
		color-scheme: light dark;
		--bg: #f5f6f8;
		--surface: #ffffff;
		--border: #e2e5ea;
		--text: #1b1e24;
		--text-muted: #6b7280;
		--accent: #f6821f;
		--ok-bg: #e3f6ea; --ok-fg: #1b7a43;
		--warn-bg: #fff2e0; --warn-fg: #b5560a;
		--off-bg: #eceef1; --off-fg: #4b5563;
		--muted-bg: #eceef1; --muted-fg: #6b7280;
	}
	@media (prefers-color-scheme: dark) {
		:root {
			--bg: #14161a;
			--surface: #1c1f25;
			--border: #2c3037;
			--text: #e7e9ee;
			--text-muted: #9aa0ac;
			--ok-bg: #103621; --ok-fg: #5fd88a;
			--warn-bg: #3a2607; --warn-fg: #f2a94b;
			--off-bg: #262a31; --off-fg: #9aa0ac;
			--muted-bg: #262a31; --muted-fg: #9aa0ac;
		}
	}
	* { box-sizing: border-box; }
	body {
		margin: 0;
		padding: 2rem 1.25rem 4rem;
		background: var(--bg);
		color: var(--text);
		font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
	}
	.page { max-width: 960px; margin: 0 auto; }
	header.hero { margin-bottom: 2rem; }
	header.hero h1 { font-size: 1.5rem; margin: 0 0 0.25rem; }
	header.hero p { margin: 0; color: var(--text-muted); font-size: 0.9rem; }
	section.card {
		background: var(--surface);
		border: 1px solid var(--border);
		border-radius: 12px;
		padding: 1.25rem 1.25rem 0.5rem;
		margin-bottom: 1.5rem;
	}
	section.card h2 { font-size: 1.05rem; margin: 0 0 0.25rem; }
	section.card p.subtitle { margin: 0 0 1rem; color: var(--text-muted); font-size: 0.85rem; }
	.table-scroll { overflow-x: auto; }
	table { width: 100%; border-collapse: collapse; font-size: 0.875rem; }
	th, td { text-align: left; padding: 0.55rem 0.6rem; border-bottom: 1px solid var(--border); white-space: nowrap; }
	th { color: var(--text-muted); font-weight: 600; font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.03em; }
	tbody tr:hover { background: color-mix(in srgb, var(--accent) 6%, transparent); }
	code.id { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; cursor: help; }
	.badge {
		display: inline-block;
		padding: 0.15rem 0.55rem;
		border-radius: 999px;
		font-size: 0.75rem;
		font-weight: 600;
	}
	.badge-ok { background: var(--ok-bg); color: var(--ok-fg); }
	.badge-warn { background: var(--warn-bg); color: var(--warn-fg); }
	.badge-off { background: var(--off-bg); color: var(--off-fg); }
	.badge-muted { background: var(--muted-bg); color: var(--muted-fg); }
	.empty { color: var(--text-muted); font-size: 0.875rem; padding: 0.5rem 0 1.25rem; }
	button.delete {
		background: transparent;
		border: 1px solid var(--border);
		color: var(--text);
		border-radius: 6px;
		padding: 0.3rem 0.65rem;
		font-size: 0.8rem;
		cursor: pointer;
	}
	button.delete:hover { border-color: var(--warn-fg); color: var(--warn-fg); }
	.hint { color: var(--text-muted); font-size: 0.7rem; margin-top: 0.2rem; white-space: normal; }
	.hero-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 1rem; flex-wrap: wrap; }
	button.run {
		background: var(--accent);
		border: none;
		color: #fff;
		border-radius: 8px;
		padding: 0.55rem 1rem;
		font-size: 0.85rem;
		font-weight: 600;
		cursor: pointer;
		white-space: nowrap;
	}
	button.run:hover { filter: brightness(1.08); }
	.banner {
		background: var(--ok-bg);
		color: var(--ok-fg);
		border-radius: 8px;
		padding: 0.6rem 0.9rem;
		font-size: 0.85rem;
		margin-bottom: 1.25rem;
	}
	.banner-warn { background: var(--warn-bg); color: var(--warn-fg); }
	section.card.setting-card { padding: 0.9rem 1.25rem; margin-bottom: 1rem; }
	/* The three read-only settings sit side by side on anything wider than a phone, and collapse
	   to one card per row below that, where three columns would be unreadably narrow. */
	.setting-row { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1rem; margin-bottom: 1.5rem; align-items: stretch; }
	.setting-row section.card.setting-card { margin-bottom: 0; }
	@media (max-width: 720px) { .setting-row { grid-template-columns: 1fr; } }
	.setting-header { display: flex; align-items: baseline; justify-content: space-between; gap: 0.75rem; flex-wrap: wrap; }
	.setting-header h2 { margin: 0; }
	.setting-card p.subtitle { margin: 0.3rem 0 0; }
	.setting-value { font-size: 1rem; font-weight: 700; color: var(--accent); white-space: nowrap; }
	details.collapsible { margin-top: 0.75rem; }
	details.collapsible summary {
		cursor: pointer;
		color: var(--text-muted);
		font-size: 0.8rem;
		padding: 0.5rem 0;
		list-style: none;
	}
	details.collapsible summary::-webkit-details-marker { display: none; }
	details.collapsible summary::before { content: "▸ "; }
	details.collapsible[open] summary::before { content: "▾ "; }
`;

function renderDeviceRow(
	device: PhysicalDevice,
	toggle: DeviceToggleState | undefined,
	policy: StalenessPolicy,
	usersWithActionableDevice: Set<string>,
): string {
	const status = deviceStatus(device, toggle, policy);
	const email = device.last_seen_user?.email;
	const emailCell = escapeHtml(email || 'Unknown');
	const id = escapeHtml(device.id);
	const nameCell = device.name
		? `<span title="${id}">${escapeHtml(device.name)}</span>`
		: `<code class="id" title="${id}">${truncateId(id)}</code>`;

	const viaSibling = isViaSibling(device, status, usersWithActionableDevice);
	const showActions = status.label === 'Stale' || viaSibling;

	const actions = showActions
		? `
			<form method="POST" action="/revoke/${id}" style="display:inline">
				<button type="submit" class="delete">Revoke</button>
			</form>
			<form method="POST" action="/delete-device/${id}" style="display:inline">
				<button type="submit" class="delete">Delete</button>
			</form>${viaSibling ? '<div class="hint">user has a stale/revoked device</div>' : ''}`
		: '';
	return `
	<tr>
		<td>${nameCell}</td>
		<td>${emailCell}</td>
		<td>${formatDate(device.last_seen_at)}</td>
		<td>${toggleOffDisplay(toggle)}</td>
		<td>${badge(status.label, status.tone)}</td>
		<td>${actions}</td>
	</tr>`;
}

/** Users who have at least one device already Stale or Revoked, see renderDeviceRow. */
function usersWithActionableDevices(devices: PhysicalDevice[], toggles: Map<string, DeviceToggleState>, policy: StalenessPolicy): Set<string> {
	const users = new Set<string>();
	for (const device of devices) {
		const status = deviceStatus(device, toggles.get(device.id), policy);
		if ((status.label === 'Stale' || status.label === 'Revoked') && device.last_seen_user?.email) {
			users.add(device.last_seen_user.email);
		}
	}
	return users;
}

/**
 * True for a device that isn't itself Stale/Revoked but shares a user with one that is. This is
 * the "no signal of its own, but the user's seat won't free until this one's dealt with too" case
 * (e.g. a device whose `last_seen_at` is still recent enough that the automatic pass won't touch
 * it). Surfaced as a manual-only action plus a page banner, never auto-revoked, since it might
 * genuinely be in active use for something else.
 */
function isViaSibling(device: PhysicalDevice, status: { label: string }, usersWithActionableDevice: Set<string>): boolean {
	const email = device.last_seen_user?.email;
	return status.label !== 'Revoked' && status.label !== 'Stale' && !!email && usersWithActionableDevice.has(email);
}

function countSiblingFlaggedDevices(devices: PhysicalDevice[], toggles: Map<string, DeviceToggleState>, policy: StalenessPolicy, usersWithActionableDevice: Set<string>): number {
	return devices.filter((device) => isViaSibling(device, deviceStatus(device, toggles.get(device.id), policy), usersWithActionableDevice)).length;
}

function deviceTable(
	devices: PhysicalDevice[],
	toggles: Map<string, DeviceToggleState>,
	policy: StalenessPolicy,
	usersWithActionableDevice: Set<string>,
): string {
	const rows = devices.map((device) => renderDeviceRow(device, toggles.get(device.id), policy, usersWithActionableDevice)).join('');
	return `
	<div class="table-scroll">
		<table>
			<thead>
				<tr><th>Device</th><th>User</th><th>Last seen</th><th>CF1 Client</th><th>Status</th><th></th></tr>
			</thead>
			<tbody>${rows}
			</tbody>
		</table>
	</div>`;
}

/**
 * Most devices never toggle WARP off, they just stay connected, so "no toggle event in the
 * last 7 days" is the common case, not a sign of trouble. It's collapsed by default to keep the
 * page focused on devices that actually need attention (Stale/Revoked), while still being one
 * click away if you want to check a specific user.
 */
/** Devices whose most recent toggle is off past the threshold, or (no toggle data) whose last_seen_at fallback marks them stale. */
function countStaleDevices(devices: PhysicalDevice[], toggles: Map<string, DeviceToggleState>, policy: StalenessPolicy): number {
	return devices.filter((device) => deviceStatus(device, toggles.get(device.id), policy).label === 'Stale').length;
}

/**
 * Summary line for the collapsed no-toggle-data section. Some of those devices are genuinely stale
 * via the last_seen_at fallback rather than "just continuously connected", so that's called out
 * when it applies; with the fallback disabled none of them can be stale at all, which is said
 * outright rather than left to look like the harmless common case.
 */
function noToggleSummary(total: number, staleCount: number, policy: StalenessPolicy): string {
	const prefix = `${total} device${total === 1 ? '' : 's'} with no toggle activity in the last 7 days`;
	if (!policy.lastSeenFallback) return `${prefix}, never auto-revoked while the last-seen fallback is disabled. Click to expand`;
	if (staleCount === 0) return `${prefix} (likely just continuously connected). Click to expand`;
	return `${prefix}, ${staleCount} ${staleCount === 1 ? 'is' : 'are'} stale by last-seen and due for revoke on the next run. Click to expand`;
}

function renderDevicesTable(devices: PhysicalDevice[], toggles: Map<string, DeviceToggleState>, policy: StalenessPolicy): string {
	if (devices.length === 0) return '<p class="empty">No devices found on this account.</p>';

	// Computed across the full list, not per-bucket: a user's stale/revoked device and its
	// no-toggle-data siblings can land in different buckets below.
	const actionableUsers = usersWithActionableDevices(devices, toggles, policy);

	const noToggleData: PhysicalDevice[] = [];
	const withToggleData: PhysicalDevice[] = [];
	for (const device of devices) {
		(toggles.has(device.id) ? withToggleData : noToggleData).push(device);
	}

	const visibleTable =
		withToggleData.length > 0
			? deviceTable(withToggleData, toggles, policy, actionableUsers)
			: '<p class="empty">No devices with toggle activity in the last 7 days.</p>';

	const collapsedSection =
		noToggleData.length > 0
			? `
	<details class="collapsible">
		<summary>${noToggleSummary(noToggleData.length, countStaleDevices(noToggleData, toggles, policy), policy)}</summary>
		${deviceTable(noToggleData, toggles, policy, actionableUsers)}
	</details>`
			: '';

	return visibleTable + collapsedSection;
}

function renderRegistrationsTable(registrations: DeviceRegistration[]): string {
	if (registrations.length === 0) return '<p class="empty">No revoked registrations pending deletion.</p>';
	const rows = registrations
		.map((reg) => {
			const name = escapeHtml(reg.name || 'Unnamed');
			const email = escapeHtml(reg.user?.email || 'Unknown');
			const model = escapeHtml(reg.model || reg.device_type || 'Unknown');
			const id = escapeHtml(reg.id);
			return `
			<tr>
				<td>${name}</td>
				<td>${email}</td>
				<td>${model}</td>
				<td>${formatDate(reg.last_seen || reg.revoked_at)}</td>
				<td>
					<form method="POST" action="/delete/${id}">
						<button type="submit" class="delete">Delete</button>
					</form>
				</td>
			</tr>`;
		})
		.join('');

	return `
	<div class="table-scroll">
		<table>
			<thead>
				<tr><th>Name</th><th>User</th><th>Device profile</th><th>Last seen</th><th></th></tr>
			</thead>
			<tbody>${rows}
			</tbody>
		</table>
	</div>`;
}

function renderPage(
	devices: PhysicalDevice[],
	registrations: DeviceRegistration[],
	toggles: Map<string, DeviceToggleState>,
	toggleError: string | null,
	seatExpiration: string | undefined,
	seatExpirationError: string | null,
	env: Env,
	justRan: boolean,
	justRanBudgetExhausted: boolean,
): Response {
	const policy = stalenessPolicy(env);
	const siblingFlaggedCount = countSiblingFlaggedDevices(devices, toggles, policy, usersWithActionableDevices(devices, toggles, policy));
	const noToggleDevices = devices.filter((device) => !toggles.has(device.id));
	const noToggleStaleCount = countStaleDevices(noToggleDevices, toggles, policy);
	const html = `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<title>CF-ZT-Logoff</title>
	<style>${PAGE_STYLE}</style>
</head>
<body>
	<div class="page">
		${
			env.DRY_RUN === 'true'
				? '<div class="banner banner-warn"><strong>Dry run is ON</strong>: scheduled and manual runs log what they would revoke and delete, but change nothing. Set <code>DRY_RUN</code> to <code>false</code> in <code>wrangler.jsonc</code>\'s <code>vars</code> block and redeploy to enable automated actions. The manual buttons on the rows below are <em>not</em> affected and revoke/delete immediately.</div>'
				: ''
		}
		${justRan ? '<div class="banner">Manual run complete. Lists below are refreshed. Check Worker logs for full details.</div>' : ''}
		${
			justRan && justRanBudgetExhausted
				? '<div class="banner banner-warn">That run hit its subrequest budget and stopped early, some stale devices/registrations were left untouched and will be picked up on the next run. Set WORKER_PLAN=paid if you\'re on a Workers Paid plan to raise the budget, or click "Run now" again now.</div>'
				: ''
		}
		${
			toggleError
				? `<div class="banner banner-warn">DEX toggle-event lookup failed: ${escapeHtml(
						toggleError,
				  )}. CF1 Client / Status columns below may be incomplete until this is resolved.</div>`
				: ''
		}
		${
			seatExpirationError
				? `<div class="banner banner-warn">Seat expiration lookup failed: ${escapeHtml(seatExpirationError)}</div>`
				: !seatExpiration
				  ? '<div class="banner banner-warn">Seat expiration is not configured, Cloudflare\'s native "remove inactive users from seats" setting (Zero Trust &gt; Settings &gt; Admin Controls) is unset, so seats will never automatically free even after this Worker revokes devices. Set it directly in the Cloudflare dashboard.</div>'
				  : ''
		}
		${
			siblingFlaggedCount > 0
				? `<div class="banner banner-warn">${siblingFlaggedCount} device${
						siblingFlaggedCount === 1 ? '' : 's'
				  } tied to a user who has another stale/revoked device, but with no staleness signal of their own, the seat won't free until these are dealt with too. Review manually below.</div>`
				: ''
		}
		${
			noToggleStaleCount > 0
				? `<div class="banner banner-warn">${noToggleStaleCount} device${
						noToggleStaleCount === 1 ? '' : 's'
				  } with no DEX toggle data ${noToggleStaleCount === 1 ? 'is' : 'are'} marked Stale by last_seen_at and will be revoked on the next run (expand "no toggle activity" below to review now).</div>`
				: ''
		}
		<header class="hero">
			<div class="hero-row">
				<div>
					<h1>CF-ZT-Logoff</h1>
					<p>Zero Trust seat hygiene: devices whose WARP client has been toggled off past the threshold are revoked automatically, and revoked registrations are swept up here.</p>
				</div>
				<form method="POST" action="/run">
					<button type="submit" class="run">Run now</button>
				</form>
			</div>
		</header>

		<div class="setting-row">
			<section class="card setting-card">
				<div class="setting-header">
					<h2>Seat expiration</h2>
					<span class="setting-value">${escapeHtml(formatSeatExpiration(seatExpiration))}</span>
				</div>
				<p class="subtitle">Cloudflare's native "remove inactive users from seats" setting, the org-wide inactivity window that actually frees a seat. Configured in Zero Trust > Settings > Admin Controls.</p>
			</section>

			<section class="card setting-card">
				<div class="setting-header">
					<h2>Revoke threshold</h2>
					<span class="setting-value">${currentRevokeDays(env)} days</span>
				</div>
				<p class="subtitle">Devices whose most recent WARP toggle-off event is older than this many days are revoked on the next scheduled run.</p>
			</section>

			<section class="card setting-card">
				<div class="setting-header">
					<h2>Last-seen fallback</h2>
					<span class="setting-value">${policy.lastSeenFallback ? 'Enabled' : 'Disabled'}</span>
				</div>
				<p class="subtitle">${
					policy.lastSeenFallback
						? `Devices with no DEX toggle data are marked Stale from <code>last_seen_at</code> alone after ${currentRevokeDays(
								env,
						  )} days and revoked automatically. Set <code>LAST_SEEN_FALLBACK</code> to <code>false</code> in <code>wrangler.jsonc</code> to revoke only devices that actively toggled WARP off.`
						: 'Only devices that actively toggled WARP off are revoked. Devices with no DEX toggle data are left alone, however old their <code>last_seen_at</code> is. Set <code>LAST_SEEN_FALLBACK</code> to <code>true</code> in <code>wrangler.jsonc</code> to re-enable the fallback.'
				}</p>
			</section>
		</div>

		<section class="card">
			<h2>All devices</h2>
			<p class="subtitle">Every WARP device on this account. "Stale" devices toggled off more than ${currentRevokeDays(
				env,
			)} days ago and are due for revocation on the next scheduled run, or revoke/delete them now below.</p>
			${renderDevicesTable(devices, toggles, policy)}
		</section>

		<section class="card">
			<h2>Revoked registrations</h2>
			<p class="subtitle">Registrations already revoked but not yet deleted. The scheduled job deletes these automatically; use this to clear one out manually.</p>
			${renderRegistrationsTable(registrations)}
		</section>
	</div>
</body>
</html>`;

	return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

export async function handleAdminRequest(request: Request, env: Env): Promise<Response> {
	if (!isAuthorized(request, env)) return unauthorizedResponse();

	const url = new URL(request.url);

	if (request.method === 'GET' && url.pathname === '/') {
		try {
			let toggles = new Map<string, DeviceToggleState>();
			let toggleError: string | null = null;
			try {
				toggles = await fetchLatestTogglePerDevice(env);
			} catch (err) {
				toggleError = (err as Error).message;
			}
			let seatExpiration: string | undefined;
			let seatExpirationError: string | null = null;
			try {
				seatExpiration = await getSeatExpiration(env);
			} catch (err) {
				seatExpirationError = (err as Error).message;
			}
			const [devices, registrations] = await Promise.all([listDevices(env), listRevokedRegistrations(env)]);
			return renderPage(
				devices,
				registrations,
				toggles,
				toggleError,
				seatExpiration,
				seatExpirationError,
				env,
				url.searchParams.has('ran'),
				url.searchParams.get('budgetExhausted') === 'true',
			);
		} catch (err) {
			return new Response(`Error: ${(err as Error).message}`, { status: 500 });
		}
	}

	if (request.method === 'POST' && url.pathname.startsWith('/delete/')) {
		try {
			const id = url.pathname.slice('/delete/'.length);
			await deleteRegistrationById(env, id);
			return Response.redirect(url.origin + '/', 303);
		} catch (err) {
			return new Response(`Error: ${(err as Error).message}`, { status: 500 });
		}
	}

	// Manual debug controls: act on a single device immediately rather than waiting for the
	// scheduled run, so the DEX toggle-off signal can be validated by hand before trusting it
	// entirely unattended.
	if (request.method === 'POST' && url.pathname.startsWith('/revoke/')) {
		try {
			const id = url.pathname.slice('/revoke/'.length);
			await revokeDeviceById(env, id);
			return Response.redirect(url.origin + '/', 303);
		} catch (err) {
			return new Response(`Error: ${(err as Error).message}`, { status: 500 });
		}
	}

	if (request.method === 'POST' && url.pathname.startsWith('/delete-device/')) {
		try {
			const id = url.pathname.slice('/delete-device/'.length);
			await deleteRegistrationsForDevice(env, id);
			return Response.redirect(url.origin + '/', 303);
		} catch (err) {
			return new Response(`Error: ${(err as Error).message}`, { status: 500 });
		}
	}

	// Manually kicks off the same pipeline the cron trigger runs. Cloudflare has no dashboard
	// "run now" for a deployed cron trigger, so the Worker provides its own. Browser form
	// submissions (Accept: text/html) redirect back to the dashboard; anything else (curl,
	// scripts) gets the JSON run summary directly.
	if (request.method === 'POST' && url.pathname === '/run') {
		try {
			const summary = await runScheduledTasks(env);
			if ((request.headers.get('Accept') ?? '').includes('text/html')) {
				const redirect = new URL('/', url.origin);
				redirect.searchParams.set('ran', summary.finishedAt);
				if (summary.revokeCleanup.budgetExhausted) redirect.searchParams.set('budgetExhausted', 'true');
				return Response.redirect(redirect.toString(), 303);
			}
			return new Response(JSON.stringify(summary, null, 2), { headers: { 'Content-Type': 'application/json' } });
		} catch (err) {
			return new Response(`Error: ${(err as Error).message}`, { status: 500 });
		}
	}

	return new Response('Not Found', { status: 404 });
}
