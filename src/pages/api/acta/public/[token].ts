import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';

export const prerender = false;

export const GET: APIRoute = async ({ params }) => {
	const token = params.token ?? '';
	if (!token) {
		return new Response(JSON.stringify({ error: 'Token inválido' }), {
			status: 400,
			headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
		});
	}

	const row = (await env.lle_pwa
		.prepare('SELECT summary FROM acta_games WHERE token = ?')
		.bind(token)
		.first()) as { summary: string } | null;

	if (!row) {
		return new Response(JSON.stringify({ error: 'No existe' }), {
			status: 404,
			headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
		});
	}

	return new Response(row.summary, {
		status: 200,
		headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
	});
};
