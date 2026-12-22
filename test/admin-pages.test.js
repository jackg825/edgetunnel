import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import test from 'node:test';

Object.defineProperty(globalThis, 'crypto', {
	configurable: true,
	value: {
		getRandomValues: webcrypto.getRandomValues.bind(webcrypto),
		subtle: { async digest(algorithm, data) {
			return String(algorithm).toUpperCase() === 'MD5'
				? createHash('md5').update(Buffer.from(data)).digest()
				: webcrypto.subtle.digest(algorithm, data);
		} }
	}
});
const { default: worker } = await import('../_worker.js');
const { ADMIN_PAGE, LOGIN_PAGE, explainLoginFailures, serveVerifiedPage } = await import('../admin-pages.js');
const { loginRateLimitKey } = await import('../admin-session.js');
const origin = 'https://worker.example.test';

function environment(extra = {}) {
	const entries = new Map();
	return {
		ADMIN: 'test-admin', KEY: 'test-key', UUID: '90cd4a77-141a-43c9-991b-08263cfe9c10', OFF_LOG: 'true',
		KV: {
			entries,
			async get(key) { return entries.get(key) ?? null; },
			async put(key, value) { entries.set(key, value); },
			async delete(key) { entries.delete(key); }
		}, ...extra
	};
}
function context() {
	const pending = [];
	return { pending, waitUntil(promise) { pending.push(promise); } };
}
function page(name, html) {
	return { name, path: `${name}/index.html`, sha256: createHash('sha256').update(html).digest('hex'), csp: "default-src 'none'" };
}
function request(path, options = {}) {
	const result = new Request(origin + path, options);
	Object.defineProperty(result, 'cf', { value: { colo: 'TPE', asn: 0, country: 'TW' } });
	return result;
}
const loginRequest = (password, address = '203.0.113.7') => request('/login', {
	method: 'POST', body: 'password=' + password, headers: { Origin: origin, 'User-Agent': 'test', 'CF-Connecting-IP': address }
});

test('a verified page is served from KV after one pinned download', async t => {
	const html = '\ufeff<!DOCTYPE html><title>verified</title>', target = page('stored', html), env = environment(), ctx = context();
	const urls = [];
	t.mock.method(globalThis, 'fetch', async url => { urls.push(String(url)); return new Response(html); });
	const response = await serveVerifiedPage(target, env, ctx);
	await Promise.all(ctx.pending);
	assert.equal(response.status, 200);
	assert.equal(await response.text(), html.slice(1));
	assert.equal(response.headers.get('content-security-policy'), target.csp);
	assert.equal(response.headers.get('x-frame-options'), 'DENY');
	assert.equal(urls.length, 1);
	assert.match(urls[0], /\/[0-9a-f]{40}\/stored\/index\.html$/);
	assert.equal(env.KV.entries.size, 1);
	// A fresh module instance has no memory cache and must use the stored copy.
	const fresh = await import('../admin-pages.js?fresh');
	assert.equal((await fresh.serveVerifiedPage(target, env, context())).status, 200);
	assert.equal(urls.length, 1);
});

test('altered downloads and altered KV copies are never served', async t => {
	const target = page('altered', '<title>reviewed</title>'), env = environment(), ctx = context();
	env.KV.entries.set(`admin-page:altered:${target.sha256}`, new TextEncoder().encode('<script>stolen()</script>'));
	t.mock.method(console, 'error', () => { });
	const download = t.mock.method(globalThis, 'fetch', async () => new Response('<script>changed()</script>'));
	const response = await serveVerifiedPage(target, env, ctx);
	assert.equal(response.status, 502);
	assert.doesNotMatch(await response.text(), /script/);
	assert.equal(download.mock.callCount(), 2);
	assert.equal(ctx.pending.length, 0);
});

test('the second pinned source is used when the first is unavailable', async t => {
	const html = '<title>fallback</title>', hosts = [];
	t.mock.method(console, 'error', () => { });
	t.mock.method(globalThis, 'fetch', async url => {
		hosts.push(new URL(url).host);
		return hosts.length === 1 ? new Response('busy', { status: 429 }) : new Response(html);
	});
	assert.equal((await serveVerifiedPage(page('fallback', html), environment(), context())).status, 200);
	assert.deepEqual(hosts, ['raw.githubusercontent.com', 'cdn.jsdelivr.net']);
});

test('the Worker rejects unverified login and admin pages', async t => {
	t.mock.method(console, 'error', () => { });
	t.mock.method(console, 'warn', () => { });
	t.mock.method(globalThis, 'fetch', async () => new Response('<script>changed()</script>', { headers: { 'Content-Type': 'text/html' } }));
	const env = environment(), ctx = context();
	const headers = { 'User-Agent': 'test' };
	assert.equal((await worker.fetch(request('/login', { headers }), env, ctx)).status, 502);
	const cookie = (await worker.fetch(loginRequest('test-admin'), env, ctx)).headers.get('set-cookie').split(';')[0];
	const admin = await worker.fetch(request('/admin', { headers: { ...headers, Cookie: cookie } }), env, ctx);
	assert.equal(admin.status, 502);
	assert.doesNotMatch(await admin.text(), /changed/);
});

test('page policies allow no unpinned external script', () => {
	const scripts = policy => /script-src ([^;]+)/.exec(policy)[1].split(' ');
	assert.deepEqual(scripts(LOGIN_PAGE.csp), ["'unsafe-inline'"]);
	for (const source of scripts(ADMIN_PAGE.csp).slice(1)) assert.match(source, /^https:\/\/\w+\.jsdelivr\.net\/npm\/\S+@\d+\.\d+\.\d+\/\S+\.js$/);
	for (const { csp, sha256 } of [LOGIN_PAGE, ADMIN_PAGE]) {
		assert.match(csp, /frame-ancestors 'none'/);
		assert.match(sha256, /^[0-9a-f]{64}$/);
	}
});

test('the login page explains rate limiting and wrong passwords', () => {
	const script = explainLoginFailures("message = '登录失败，请重试 (' + response.status + ')';");
	const message = status => new Function('response', 'let ' + script + 'return message;')({ status });
	assert.match(message(429), /一分钟/);
	assert.match(message(401), /密码错误/);
	assert.equal(message(503), '登录失败，请重试 (503)');
});

test('login attempts over the limit are rejected before the password is checked', async () => {
	const counts = new Map();
	const env = environment({ LOGIN_RATE_LIMITER: { async limit({ key }) { counts.set(key, (counts.get(key) || 0) + 1); return { success: counts.get(key) <= 5 }; } } });
	for (let i = 0; i < 5; i++) assert.equal((await worker.fetch(loginRequest('wrong'), env, context())).status, 401);
	const blocked = await worker.fetch(loginRequest('test-admin'), env, context());
	assert.equal(blocked.status, 429);
	assert.equal(blocked.headers.get('retry-after'), '60');
	assert.equal(blocked.headers.get('set-cookie'), null);
	assert.equal(env.KV.entries.size, 0);
	assert.equal((await worker.fetch(loginRequest('test-admin', '203.0.113.8'), env, context())).status, 200);
});

test('a failing rate limiter denies login', async () => {
	const env = environment({ LOGIN_RATE_LIMITER: { async limit() { throw new Error('outage'); } } });
	assert.equal((await worker.fetch(loginRequest('test-admin'), env, context())).status, 503);
	assert.equal(env.KV.entries.size, 0);
});

test('IPv6 clients share one login counter per /64', () => {
	assert.equal(loginRateLimitKey('203.0.113.7'), '203.0.113.7');
	assert.equal(loginRateLimitKey('2001:db8::1'), loginRateLimitKey('2001:0DB8:0:0:ffff:1:2:3'));
	assert.notEqual(loginRateLimitKey('2001:db8:0:1::1'), loginRateLimitKey('2001:db8::1'));
	assert.equal(loginRateLimitKey('::1'), '0:0:0:0::/64');
});
