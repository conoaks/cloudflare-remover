import type { Env } from './env';
import { runScheduledTasks } from './runTasks';
import { handleAdminRequest } from './adminUi';

export default {
	// HTTP handler: serves the admin UI, and the authenticated /run endpoint (see runTasks.ts).
	async fetch(request: Request, env: Env): Promise<Response> {
		return handleAdminRequest(request, env);
	},

	// Scheduled handler: runs on the cron trigger configured in wrangler.jsonc.
	async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
		await runScheduledTasks(env);
	},
} satisfies ExportedHandler<Env>;
