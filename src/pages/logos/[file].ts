import { env } from 'cloudflare:workers';

export const prerender = false;

const CONTENT_TYPES: Record<string, string> = {
	svg: 'image/svg+xml',
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	webp: 'image/webp',
};

export const GET = async ({ params }: { params: Record<string, string | undefined> }) => {
	const file = params.file;

	if (!file || !/^[a-z0-9-]+\.(svg|png|jpe?g|webp)$/.test(file)) {
		return new Response('Not Found', { status: 404 });
	}

	const ext = file.slice(file.lastIndexOf('.') + 1);
	const contentType = CONTENT_TYPES[ext];
	if (!contentType) {
		return new Response('Not Found', { status: 404 });
	}

	let object = null;
	try {
		if (env?.MEDIA) {
			object = await env.MEDIA.get(`logos/${file}`);
		}
	} catch {}

	if (object !== null) {
		return new Response(object.body, {
			headers: {
				'Content-Type': contentType,
				'Cache-Control': 'public, max-age=86400',
				'X-Content-Type-Options': 'nosniff',
				'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
				'Content-Length': String(object.size),
			},
		});
	}

	// Fallback generated high-res vector emblem when not in R2
	const svg = generateLogoSvg(file);
	return new Response(svg, {
		headers: {
			'Content-Type': 'image/svg+xml; charset=utf-8',
			'Cache-Control': 'public, max-age=86400',
		},
	});
};

function generateLogoSvg(name: string): string {
	const baseName = name.replace(/\.[^.]+$/, '').toLowerCase();
	const teamThemes: Record<string, { bg: string; fg: string; text: string; sub?: string }> = {
		emerge: { bg: '#15803d', fg: '#ffffff', text: 'EMERGE', sub: 'BASKET' },
		cants: { bg: '#1d4ed8', fg: '#ffffff', text: 'CANTS', sub: 'BC' },
		chino: { bg: '#b91c1c', fg: '#ffffff', text: 'CHINO', sub: 'HILLS' },
		grayos: { bg: '#475569', fg: '#ffffff', text: 'GRAYOS', sub: 'CLUB' },
		olimpacos: { bg: '#7e22ce', fg: '#ffffff', text: 'OLIMPACOS', sub: 'BC' },
		proballers: { bg: '#ea580c', fg: '#ffffff', text: 'PROBALLERS', sub: 'ELCHE' },
		ruskinol: { bg: '#be123c', fg: '#ffffff', text: 'RUSKIÑOL', sub: 'BASKET' },
		totonto: { bg: '#4c1d95', fg: '#fbbf24', text: 'TOTONTO', sub: 'RAPTORS' },
	};

	const key = Object.keys(teamThemes).find((k) => baseName.includes(k));
	const theme = key
		? teamThemes[key]
		: {
				bg: '#641B24',
				fg: '#ffffff',
				text: baseName.toUpperCase().slice(0, 8),
				sub: 'BALONCESTO',
			};

	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="120" height="120">
  <defs>
    <radialGradient id="g_${baseName}" cx="30%" cy="30%" r="70%">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.25"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0.2"/>
    </radialGradient>
    <filter id="shadow_${baseName}" x="-10%" y="-10%" width="120%" height="120%">
      <feDropShadow dx="0" dy="3" stdDeviation="3" flood-opacity="0.25"/>
    </filter>
  </defs>
  <rect width="112" height="112" x="4" y="4" rx="26" fill="${theme.bg}" filter="url(#shadow_${baseName})"/>
  <rect width="112" height="112" x="4" y="4" rx="26" fill="url(#g_${baseName})"/>
  <circle cx="60" cy="50" r="26" fill="none" stroke="${theme.fg}" stroke-width="2.5" opacity="0.35"/>
  <path d="M 34 50 H 86" stroke="${theme.fg}" stroke-width="2.5" opacity="0.45"/>
  <path d="M 60 24 V 76" stroke="${theme.fg}" stroke-width="2.5" opacity="0.45"/>
  <path d="M 42 30 C 50 40 50 60 42 70" fill="none" stroke="${theme.fg}" stroke-width="2" opacity="0.4"/>
  <path d="M 78 30 C 70 40 70 60 78 70" fill="none" stroke="${theme.fg}" stroke-width="2" opacity="0.4"/>
  <text x="60" y="56" font-family="system-ui, -apple-system, sans-serif" font-size="14" font-weight="900" fill="${theme.fg}" text-anchor="middle" letter-spacing="0.5">${theme.text}</text>
  <text x="60" y="96" font-family="system-ui, -apple-system, sans-serif" font-size="9" font-weight="800" fill="${theme.fg}" text-anchor="middle" opacity="0.9" letter-spacing="1.5">${theme.sub || ''}</text>
</svg>`;
}