const MAX_FAILURES = 5;
const WINDOW_MS = 60000;

// One Durable Object instance per client address, so every Cloudflare location
// shares the same count. Storage input gates make the read and write atomic.
export class LoginLimiter {
	constructor(state) { this.storage = state.storage; }

	async fetch(request) {
		if (new URL(request.url).pathname === '/clear') {
			await this.storage.deleteAlarm();
			await this.storage.deleteAll();
			return Response.json({ allowed: true });
		}
		const now = Date.now();
		let attempts = await this.storage.get('attempts');
		if (!attempts || now >= attempts.resetAt) attempts = { count: 0, resetAt: now + WINDOW_MS };
		if (attempts.count >= MAX_FAILURES) return Response.json({ allowed: false, retryAfter: Math.ceil((attempts.resetAt - now) / 1000) });
		attempts.count++;
		await this.storage.put('attempts', attempts);
		await this.storage.setAlarm(attempts.resetAt);
		return Response.json({ allowed: true });
	}

	async alarm() { await this.storage.deleteAll(); }
}

// IPv6 clients usually control a whole /64, so they share one counter.
export function loginClientKey(address) {
	if (!address.includes(':') || address.includes('.')) return address;
	const [head, tail] = address.toLowerCase().split('::');
	const groups = head ? head.split(':') : [];
	if (tail !== undefined) {
		const rest = tail ? tail.split(':') : [];
		groups.push(...Array(Math.max(0, 8 - groups.length - rest.length)).fill('0'), ...rest);
	}
	return groups.slice(0, 4).map(group => parseInt(group, 16).toString(16)).join(':') + '::/64';
}

async function callLimiter(request, env, action) {
	if (!env.LOGIN_LIMITER) {
		console.warn('LOGIN_LIMITER is not configured; login attempts are not limited');
		return { allowed: true };
	}
	const id = env.LOGIN_LIMITER.idFromName(loginClientKey(request.headers.get('CF-Connecting-IP') || 'unknown'));
	const response = await env.LOGIN_LIMITER.get(id).fetch(`https://login-limiter/${action}`, { method: 'POST' });
	if (!response.ok) throw new Error(`Login limiter returned HTTP ${response.status}`);
	return response.json();
}

// The attempt is counted before the password is checked, so parallel guesses cannot
// slip past the limit. A correct password then clears the count.
export const countLoginAttempt = (request, env) => callLimiter(request, env, 'attempt');
export const clearLoginAttempts = (request, env) => callLimiter(request, env, 'clear');
