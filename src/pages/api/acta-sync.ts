import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { applyActaSync, type ActaSyncPayload } from '../../lib/acta-sync';

export const prerender = false;

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			'Content-Type': 'application/json',
			'Cache-Control': 'no-store',
		},
	});
}

const DEFAULT_ACTA_SYNC_SECRET = 'lle-acta-sync-2026';

function getConfiguredSecret(): string {
	const secret = (env as unknown as { ACTA_SYNC_SECRET?: string }).ACTA_SYNC_SECRET?.trim();
	if (secret) return secret;
	// TODO: rotate to a random Worker secret and remove this fallback.
	console.warn('[acta-sync] ACTA_SYNC_SECRET not configured; using legacy default fallback');
	return DEFAULT_ACTA_SYNC_SECRET;
}

function readRequestSecret(request: Request): string {
	const header = request.headers.get('x-acta-secret')?.trim();
	if (header) return header;
	const auth = request.headers.get('authorization')?.trim() ?? '';
	return auth.replace(/^Bearer\s+/i, '').trim();
}

export const POST: APIRoute = async ({ request }) => {
	const secret = getConfiguredSecret();
	const provided = readRequestSecret(request);
	if (!provided || provided !== secret) {
		console.warn('[acta-sync] unauthorized request');
		return json({ error: 'No autorizado' }, 401);
	}

	let body: ActaSyncPayload;
	try {
		body = (await request.json()) as ActaSyncPayload;
	} catch {
		return json({ error: 'JSON inválido' }, 400);
	}

	const result = await applyActaSync(body);
	if (!result.ok) {
		return json({ error: result.error }, result.status);
	}

	console.log(
		`[acta-sync] ${result.mode} matchId=${result.matchId} resolvedBy=${result.resolvedBy}`,
	);
	return json(result);
};
