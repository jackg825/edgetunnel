import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID, webcrypto } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import test from 'node:test';
import tls from 'node:tls';

Object.defineProperty(globalThis, 'crypto', {
	configurable: true,
	value: {
		getRandomValues: webcrypto.getRandomValues.bind(webcrypto), randomUUID,
		subtle: new Proxy(webcrypto.subtle, {
			get(target, property) {
				if (property === 'digest') return async (algorithm, data) => String(algorithm).toUpperCase() === 'MD5'
					? createHash('md5').update(Buffer.from(data)).digest()
					: target.digest(algorithm, data);
				const value = Reflect.get(target, property, target);
				return typeof value === 'function' ? value.bind(target) : value;
			}
		})
	}
});

const { default: worker } = await import('../_worker.js');
const uuid = '90cd4a77-141a-43c9-991b-08263cfe9c10';

function connectLocal({ hostname, port }) {
	assert.equal(hostname, '127.0.0.1');
	const socket = net.connect(port, hostname);
	socket.on('error', () => { });
	const { readable, writable } = Duplex.toWeb(socket);
	return {
		readable, writable,
		opened: new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); }),
		closed: new Promise(resolve => socket.once('close', resolve)),
		close() { socket.destroy(); }
	};
}

test('HTTPS proxy handshake completes when the server optionally requests a client certificate', { timeout: 15000 }, async t => {
	const directory = await mkdtemp(join(tmpdir(), 'edgetunnel-tls-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const keyPath = join(directory, 'key.pem'), certPath = join(directory, 'cert.pem');
	execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
	const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);

	for (const version of ['TLSv1.2', 'TLSv1.3']) {
		await t.test(version, async t => {
			let connectLine, payload, protocol, tlsError, handshakes = 0;
			const received = Promise.withResolvers();
			received.promise.catch(() => { });
			const sockets = new Set();
			const server = tls.createServer({ key, cert, minVersion: version, maxVersion: version, requestCert: true, rejectUnauthorized: false }, socket => {
				handshakes++;
				sockets.add(socket);
				socket.on('error', () => { });
				protocol = socket.getProtocol();
				socket.once('data', data => {
					connectLine = data.toString().split('\r\n')[0];
					socket.write('HTTP/1.1 200 OK\r\n\r\n');
					socket.once('data', data => { payload = [...data]; received.resolve(); });
				});
			});
			server.on('tlsClientError', error => { tlsError ||= error; received.reject(error); });
			await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
			t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });

			const host = Buffer.from('example.com');
			const packet = Buffer.concat([Buffer.from([0]), Buffer.from(uuid.replaceAll('-', ''), 'hex'), Buffer.from([0, 1, 1, 187, 2, host.length]), host, Buffer.from([7, 8, 9])]);
			const response = await worker.fetch({
				url: `https://worker.example.test/https://127.0.0.1:${server.address().port}`,
				method: 'POST', headers: new Headers({ 'content-type': 'application/octet-stream' }),
				body: new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(packet)); } }),
				cf: { colo: 'TPE', country: 'TW', asn: 0 }, fetcher: { connect: connectLocal }
			}, { ADMIN: 'test-admin', UUID: uuid }, { waitUntil() { } });
			if (tlsError) throw tlsError;
			assert.equal(response.status, 200);
			await received.promise;
			assert.equal(protocol, version);
			assert.equal(handshakes, 1);
			assert.equal(connectLine, 'CONNECT example.com:443 HTTP/1.1');
			assert.deepEqual(payload, [7, 8, 9]);
			await response.body.cancel();
		});
	}
});
