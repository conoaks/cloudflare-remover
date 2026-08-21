export interface Env {
	API_TOKEN: string;
	ACCOUNT_ID: string;
	/** Days a device's most recent DEX WARP toggle-off event may age before its session is revoked. Must stay under 7. Default 3. */
	REVOKE_INACTIVE_DAYS?: string;
	/** Set to "true" to log intended actions without calling revoke/delete. */
	DRY_RUN?: string;
	/**
	 * Set to "false" to disable the `last_seen_at` fallback, so only devices with an actual DEX
	 * WARP toggle-off event are ever revoked. Anything else (including unset) leaves it enabled,
	 * which is the default. See `isStaleDevice` in revokeAndCleanup.ts and the README.
	 */
	LAST_SEEN_FALLBACK?: string;
	/**
	 * "free" (default) or "paid": which Workers plan this is deployed on. Controls the
	 * self-imposed subrequest budget for the scheduled run (45 on free, 9500 on paid), so a run
	 * degrades gracefully (stopping early, picked up next run) instead of throwing when it would
	 * exceed Cloudflare's real per-invocation subrequest cap (50 on Free, 10,000 on Paid). See
	 * subrequestBudget.ts and the README.
	 */
	WORKER_PLAN?: string;
	/** Shared secret required (as `Authorization: Bearer <token>`) to view/use the admin UI. */
	ADMIN_TOKEN: string;
}
