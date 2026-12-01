import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import {
	clearLiveAndResultStatements,
	getAdminMatch,
	getTeamPlayers,
	recomputeStandings,
} from '../../lib/db';

export const prerender = false;

interface ActaPlayerPayload {
	number: string | number;
	name: string;
	points: number;
	fg2: number;
	fg3: number;
	ftm: number;
	fta: number;
	fouls: number;
	played?: boolean;
}

interface QuarterPayload {
	q1?: number | null;
	q2?: number | null;
	q3?: number | null;
	q4?: number | null;
	ot1?: number | null;
	ot2?: number | null;
	ot3?: number | null;
}

interface ActaSyncPayload {
	matchId?: number | null;
	week?: number | null;
	homeTeam?: string;
	awayTeam?: string;
	mode: 'live' | 'final' | 'reset';
	actaGameId?: string;
	homeScore: number;
	awayScore: number;
	period?: number;
	clockMs?: number;
	shotSec?: number | null;
	quarters?: {
		home?: QuarterPayload;
		away?: QuarterPayload;
	};
	players?: {
		home?: ActaPlayerPayload[];
		away?: ActaPlayerPayload[];
		meta?: Record<string, unknown>;
	};
	pbp?: unknown[];
	observations?: string | null;
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			'Content-Type': 'application/json',
			'Cache-Control': 'no-store',
		},
	});
}

function normalizeName(name: string): string {
	return name
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.trim()
		.toLowerCase();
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

/** League-local calendar date (YYYY-MM-DD); used to gate same-day resets. */
function leagueToday(): string {
	return new Intl.DateTimeFormat('en-CA', {
		timeZone: 'Europe/Madrid',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
	}).format(new Date());
}

async function resolveMatchId(body: ActaSyncPayload): Promise<
	{ matchId: number; resolvedBy: 'matchId' | 'week+teams' } | { error: string; status: number }
> {
	const explicitId = Number(body.matchId);
	if (Number.isInteger(explicitId) && explicitId > 0) {
		return { matchId: explicitId, resolvedBy: 'matchId' };
	}

	const normHome = normalizeName(body.homeTeam || '');
	const normAway = normalizeName(body.awayTeam || '');
	const week = Number(body.week);
	if (!normHome || !normAway || !Number.isInteger(week) || week <= 0) {
		return {
			error: 'Falta matchId o week/homeTeam/awayTeam para resolver el partido',
			status: 400,
		};
	}

	const teamsRes = await env.lle_pwa.prepare('SELECT id, name, short_name FROM teams').all();
	const teams = teamsRes.results as { id: number; name: string; short_name: string }[];
	const findTeamId = (norm: string) =>
		teams.find((t) => normalizeName(t.name) === norm || normalizeName(t.short_name) === norm)?.id ?? null;

	const homeId = findTeamId(normHome);
	const awayId = findTeamId(normAway);
	if (!homeId || !awayId) {
		return { error: 'No se pudieron resolver los equipos indicados', status: 404 };
	}

	const matchesRes = await env.lle_pwa
		.prepare(
			`SELECT id
			 FROM matches
			 WHERE week = ? AND home_team_id = ? AND away_team_id = ?`,
		)
		.bind(week, homeId, awayId)
		.all();
	const matches = matchesRes.results as { id: number }[];

	if (matches.length === 0) {
		return { error: 'Partido no encontrado para la jornada y equipos indicados', status: 404 };
	}
	if (matches.length > 1) {
		return { error: 'Resolución ambigua: hay más de un partido para esa jornada y equipos', status: 409 };
	}

	return { matchId: matches[0].id, resolvedBy: 'week+teams' };
}

async function resolvePlayerId(
	teamId: number,
	p: ActaPlayerPayload,
	existing: { id: number; name: string; number: string | null }[],
	createdPlayers: { teamId: number; id: number; name: string; number: string | null }[],
): Promise<number> {
	const numStr = String(p.number ?? '').trim();
	const normName = normalizeName(p.name || '');

	if (normName) {
		const byName = existing.find((e) => normalizeName(e.name) === normName);
		if (byName) return byName.id;
	}
	if (numStr) {
		const byNum = existing.find((e) => (e.number ?? '').trim() === numStr);
		if (byNum) return byNum.id;
	}

	const cleanName = (p.name || `Jugador #${numStr || '?'}`).trim();
	await env.lle_pwa
		.prepare('INSERT OR IGNORE INTO players (team_id, name, number) VALUES (?, ?, ?)')
		.bind(teamId, cleanName, numStr || null)
		.run();

	const created = (await env.lle_pwa
		.prepare('SELECT id, name, number FROM players WHERE team_id = ? AND name = ? LIMIT 1')
		.bind(teamId, cleanName)
		.first()) as { id: number; name: string; number: string | null } | null;

	if (!created) {
		throw new Error(`No se pudo crear el jugador ${cleanName}`);
	}

	const entry = { id: created.id, name: created.name, number: created.number };
	existing.push(entry);
	createdPlayers.push({ teamId, ...entry });
	return created.id;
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

	if (body.mode !== 'live' && body.mode !== 'final' && body.mode !== 'reset') {
		return json({ error: 'mode inválido (usa live, final o reset)' }, 400);
	}

	const resolved = await resolveMatchId(body);
	if ('error' in resolved) {
		return json({ error: resolved.error }, resolved.status);
	}

	const matchId = resolved.matchId;
	const match = await getAdminMatch(matchId);
	if (!match) {
		return json({ error: 'Partido no encontrado' }, 404);
	}

	const homeScore = Math.max(0, Math.round(Number(body.homeScore) || 0));
	const awayScore = Math.max(0, Math.round(Number(body.awayScore) || 0));
	const hq = body.quarters?.home ?? {};
	const aq = body.quarters?.away ?? {};

	// Every result-changing call leaves an audit row: which match, from which
	// acta game, the prior/next state and who called it.
	type ResultEventMode = 'final' | 'reset' | 'reset_blocked';
	const source = `${request.headers.get('cf-connecting-ip') ?? 'unknown'} · ${(request.headers.get('user-agent') ?? 'unknown').slice(0, 160)}`;
	const resultEvent = (
		mode: ResultEventMode,
		after: { status: string; homeScore: number | null; awayScore: number | null },
	) =>
		env.lle_pwa
			.prepare(
				`INSERT INTO match_result_events
					(match_id, mode, status_before, status_after,
					 home_score_before, away_score_before, home_score_after, away_score_after,
					 acta_game_id, source)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(
				matchId,
				mode,
				match.status,
				after.status,
				match.home_score,
				match.away_score,
				after.homeScore,
				after.awayScore,
				body.actaGameId ?? null,
				source,
			);

	if (body.mode === 'live') {
		if (match.status !== 'scheduled') {
			return json({ error: 'Solo se puede sincronizar live en partidos programados' }, 409);
		}

		await env.lle_pwa
			.prepare(
				`INSERT INTO live_matches (
					match_id, home_score, away_score, period, clock_ms, shot_sec,
					home_q1, home_q2, home_q3, home_q4,
					away_q1, away_q2, away_q3, away_q4,
					home_ot1, home_ot2, home_ot3,
					away_ot1, away_ot2, away_ot3,
					pbp_json, stats_json, acta_game_id, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
				ON CONFLICT(match_id) DO UPDATE SET
					home_score = excluded.home_score,
					away_score = excluded.away_score,
					period = excluded.period,
					clock_ms = excluded.clock_ms,
					shot_sec = excluded.shot_sec,
					home_q1 = excluded.home_q1, home_q2 = excluded.home_q2, home_q3 = excluded.home_q3, home_q4 = excluded.home_q4,
					away_q1 = excluded.away_q1, away_q2 = excluded.away_q2, away_q3 = excluded.away_q3, away_q4 = excluded.away_q4,
					home_ot1 = excluded.home_ot1, home_ot2 = excluded.home_ot2, home_ot3 = excluded.home_ot3,
					away_ot1 = excluded.away_ot1, away_ot2 = excluded.away_ot2, away_ot3 = excluded.away_ot3,
					pbp_json = excluded.pbp_json,
					stats_json = excluded.stats_json,
					acta_game_id = excluded.acta_game_id,
					updated_at = datetime('now')`,
			)
			.bind(
				matchId,
				homeScore,
				awayScore,
				Math.max(1, Math.round(Number(body.period) || 1)),
				Math.max(0, Math.round(Number(body.clockMs) || 0)),
				body.shotSec ?? null,
				hq.q1 ?? null,
				hq.q2 ?? null,
				hq.q3 ?? null,
				hq.q4 ?? null,
				aq.q1 ?? null,
				aq.q2 ?? null,
				aq.q3 ?? null,
				aq.q4 ?? null,
				hq.ot1 ?? null,
				hq.ot2 ?? null,
				hq.ot3 ?? null,
				aq.ot1 ?? null,
				aq.ot2 ?? null,
				aq.ot3 ?? null,
				body.pbp ? JSON.stringify(body.pbp.slice(0, 200)) : null,
				body.players ? JSON.stringify(body.players) : null,
				body.actaGameId ?? null,
			)
			.run();

		console.log(
			`[acta-sync] live matchId=${matchId} resolvedBy=${resolved.resolvedBy} actaGameId=${body.actaGameId ?? '-'}`,
		);
		return json({ ok: true, mode: 'live', matchId, resolvedBy: resolved.resolvedBy, homeScore, awayScore });
	}

	if (body.mode === 'final') {
		const [homeExisting, awayExisting] = await Promise.all([
			getTeamPlayers(match.home_id),
			getTeamPlayers(match.away_id),
		]);
		const createdPlayers: { teamId: number; id: number; name: string; number: string | null }[] = [];

		const statements = [
			env.lle_pwa
				.prepare(
					`UPDATE matches SET
						status = 'finished',
						forfeit_team_id = NULL,
						home_score = ?, away_score = ?,
						home_q1 = ?, home_q2 = ?, home_q3 = ?, home_q4 = ?,
						away_q1 = ?, away_q2 = ?, away_q3 = ?, away_q4 = ?,
						home_ot1 = ?, home_ot2 = ?, home_ot3 = ?,
						away_ot1 = ?, away_ot2 = ?, away_ot3 = ?,
						observations = ?, pbp_json = ?
					 WHERE id = ?`,
				)
				.bind(
					homeScore,
					awayScore,
					hq.q1 ?? null,
					hq.q2 ?? null,
					hq.q3 ?? null,
					hq.q4 ?? null,
					aq.q1 ?? null,
					aq.q2 ?? null,
					aq.q3 ?? null,
					aq.q4 ?? null,
					hq.ot1 ?? null,
					hq.ot2 ?? null,
					hq.ot3 ?? null,
					aq.ot1 ?? null,
					aq.ot2 ?? null,
					aq.ot3 ?? null,
					body.observations?.trim() || null,
					body.pbp ? JSON.stringify(body.pbp.slice(0, 200)) : null,
					matchId,
				),
			env.lle_pwa.prepare('DELETE FROM match_stats WHERE match_id = ?').bind(matchId),
			env.lle_pwa.prepare('DELETE FROM live_matches WHERE match_id = ?').bind(matchId),
		];

		const insertStat = async (
			teamId: number,
			list: ActaPlayerPayload[],
			existing: { id: number; name: string; number: string | null }[],
		) => {
			for (const p of list) {
				if (p.played === false) continue;
				const playerId = await resolvePlayerId(teamId, p, existing, createdPlayers);
				const fg2 = Math.max(0, Math.round(Number(p.fg2) || 0));
				const fg3 = Math.max(0, Math.round(Number(p.fg3) || 0));
				const ftm = Math.max(0, Math.round(Number(p.ftm) || 0));
				const fta = Math.max(ftm, Math.round(Number(p.fta) || 0));
				const fouls = Math.max(0, Math.min(5, Math.round(Number(p.fouls) || 0)));
				const pts = fg2 * 2 + fg3 * 3 + ftm;

				statements.push(
					env.lle_pwa
						.prepare(
							`INSERT OR REPLACE INTO match_stats
								(match_id, player_id, points, field_goals_made, three_pt_made,
								 free_throws_made, free_throws_attempted, fouls)
							 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
						)
						.bind(matchId, playerId, pts, fg2, fg3, ftm, fta, fouls),
				);
			}
		};

		await insertStat(match.home_id, body.players?.home ?? [], homeExisting);
		await insertStat(match.away_id, body.players?.away ?? [], awayExisting);

		statements.push(resultEvent('final', { status: 'finished', homeScore, awayScore }));

		await env.lle_pwa.batch(statements);
		await recomputeStandings();

		if (createdPlayers.length > 0) {
			console.warn(`[acta-sync] final matchId=${matchId} createdPlayers=${createdPlayers.length}`, createdPlayers);
		} else {
			console.log(
				`[acta-sync] final matchId=${matchId} resolvedBy=${resolved.resolvedBy} actaGameId=${body.actaGameId ?? '-'} score=${homeScore}-${awayScore}`,
			);
		}

		return json({
			ok: true,
			mode: 'final',
			matchId,
			resolvedBy: resolved.resolvedBy,
			homeScore,
			awayScore,
			createdPlayers,
		});
	}

	// reset
	// A closed match can only be reset on its own matchday. A stale acta game
	// (or a repeated reset) must never wipe a result signed on another date.
	const today = leagueToday();
	const carriesResult = match.status === 'finished' || match.status === 'forfeit';
	if (carriesResult && match.date !== today) {
		try {
			await resultEvent('reset_blocked', {
				status: match.status,
				homeScore: match.home_score,
				awayScore: match.away_score,
			}).run();
		} catch (err) {
			// Best effort: the guard must block even if the audit table is missing.
			console.warn('[acta-sync] could not write reset_blocked audit row', err);
		}
		console.warn(
			`[acta-sync] reset blocked matchId=${matchId} matchDate=${match.date} today=${today} status=${match.status} actaGameId=${body.actaGameId ?? '-'}`,
		);
		return json(
			{
				error: `Reset bloqueado: el partido es del ${match.date} y hoy es ${today}. Corregí el resultado desde el admin.`,
			},
			409,
		);
	}

	const statements = [
		...clearLiveAndResultStatements(matchId),
		env.lle_pwa
			.prepare(
				`UPDATE matches SET
					status = 'scheduled',
					forfeit_team_id = NULL,
					observations = NULL
				 WHERE id = ?`,
			)
			.bind(matchId),
		resultEvent('reset', { status: 'scheduled', homeScore: null, awayScore: null }),
	];
	await env.lle_pwa.batch(statements);
	await recomputeStandings();

	console.log(
		`[acta-sync] reset matchId=${matchId} resolvedBy=${resolved.resolvedBy} actaGameId=${body.actaGameId ?? '-'}`,
	);
	return json({ ok: true, mode: 'reset', matchId, resolvedBy: resolved.resolvedBy });
};
