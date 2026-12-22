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
const { default: worker, LoginLimiter } = await import('../_worker.js');
const { loginClientKey } = await import('../login-limiter.js');
const origin = 'https://worker.example.test';
const context = { waitUntil() { } };

function memoryStorage() {
	const values = new Map();
	return {
		values, alarmAt: null,
		async get(key) { return structuredClone(values.get(key)); },
		async put(key, value) { values.set(key, structuredClone(value)); },
		async deleteAll() { values.clear(); },
		async setAlarm(time) { this.alarmAt = time; },
		async deleteAlarm() { this.alarmAt = null; }
	};
}
// Serializes calls per object, as Durable Object input gates do around storage.
function limiterNamespace() {
	const objects = new Map();
	return {
		objects,
		idFromName: name => name,
		get(name) {
			if (!objects.has(name)) {
				const storage = memoryStorage();
				objects.set(name, { storage, limiter: new LoginLimiter({ storage }), queue: Promise.resolve() });
			}
			const object = objects.get(name);
			return { fetch: (url, init) => object.queue = object.queue.then(() => object.limiter.fetch(new Request(url, init))) };
		}
	};
}
function environment(LOGIN_LIMITER = limiterNamespace()) {
	const entries = new Map();
	return {
		ADMIN: 'test-admin', KEY: 'test-key', UUID: '90cd4a77-141a-43c9-991b-08263cfe9c10', OFF_LOG: 'true', LOGIN_LIMITER,
		KV: {
			entries,
			async get(key) { return entries.get(key) ?? null; },
			async put(key, value) { entries.set(key, value); },
			async delete(key) { entries.delete(key); }
		}
	};
}
function login(env, password, address = '203.0.113.7') {
	const request = new Request(origin + '/login', {
		method: 'POST', body: 'password=' + password, headers: { Origin: origin, 'User-Agent': 'test', 'CF-Connecting-IP': address }
	});
	Object.defineProperty(request, 'cf', { value: { colo: 'TPE', asn: 0, country: 'TW' } });
	return worker.fetch(request, env, context);
}

test('failed logins over the limit are blocked before the password is checked', async () => {
	const env = environment();
	for (let i = 0; i < 5; i++) assert.equal((await login(env, 'wrong')).status, 401);
	const blocked = await login(env, 'test-admin');
	assert.equal(blocked.status, 429);
	assert.ok(Number(blocked.headers.get('retry-after')) > 0 && Number(blocked.headers.get('retry-after')) <= 60);
	assert.equal(blocked.headers.get('set-cookie'), null);
	assert.equal(env.KV.entries.size, 0);
	assert.equal((await login(env, 'test-admin', '203.0.113.8')).status, 200);
});

test('parallel guesses cannot exceed the limit', async () => {
	const env = environment();
	const statuses = (await Promise.all(Array.from({ length: 20 }, () => login(env, 'wrong')))).map(response => response.status);
	assert.equal(statuses.filter(status => status === 401).length, 5);
	assert.equal(statuses.filter(status => status === 429).length, 15);
});

test('a correct password clears earlier failures', async () => {
	const env = environment();
	for (let round = 0; round < 3; round++) {
		for (let i = 0; i < 4; i++) assert.equal((await login(env, 'wrong')).status, 401);
		assert.equal((await login(env, 'test-admin')).status, 200);
	}
	const { storage } = env.LOGIN_LIMITER.objects.get('203.0.113.7');
	assert.equal(storage.values.size, 0);
	assert.equal(storage.alarmAt, null);
});

test('the block ends after a minute, is not extended by retries, and leaves no stored data', async t => {
	const env = environment();
	let now = 1000000;
	t.mock.method(Date, 'now', () => now);
	for (let i = 0; i < 5; i++) await login(env, 'wrong');
	const { storage, limiter } = env.LOGIN_LIMITER.objects.get('203.0.113.7');
	assert.equal(storage.alarmAt, 1060000);
	now += 59000;
	const blocked = await login(env, 'wrong');
	assert.equal(blocked.status, 429);
	assert.equal(blocked.headers.get('retry-after'), '1');
	now += 1000;
	assert.equal((await login(env, 'wrong')).status, 401);
	await limiter.alarm();
	assert.equal(storage.values.size, 0);
});

test('a failing limiter denies login without affecting other pages', async () => {
	const env = environment({ idFromName: name => name, get: () => ({ fetch: async () => { throw new Error('outage'); } }) });
	assert.equal((await login(env, 'test-admin')).status, 503);
	assert.equal(env.KV.entries.size, 0);
	const robots = new Request(origin + '/robots.txt');
	Object.defineProperty(robots, 'cf', { value: { colo: 'TPE', asn: 0, country: 'TW' } });
	assert.equal((await worker.fetch(robots, env, context)).status, 200);
});

test('IPv6 clients share one login counter per /64', () => {
	assert.equal(loginClientKey('203.0.113.7'), '203.0.113.7');
	assert.equal(loginClientKey('2001:db8::1'), loginClientKey('2001:0DB8:0:0:ffff:1:2:3'));
	assert.notEqual(loginClientKey('2001:db8:0:1::1'), loginClientKey('2001:db8::1'));
	assert.equal(loginClientKey('::1'), '0:0:0:0::/64');
});
