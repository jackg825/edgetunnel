// The login and admin pages come from a third-party repository without a license,
// so they are not copied into this public repository. Each one is pinned to a
// reviewed commit, checked against its SHA-256, and then kept in this Worker's KV.
// To update: review the upstream diff, then change the commit and both hashes.
const COMMIT = 'fe240bab69bb8a203964bd943fe68c8a38e2176d';
const REPOSITORY = 'edt-pages/edt-pages.github.io';
const CDN_MIRRORS = ['testingcf', 'gcore', 'originfastly', 'cdn'].map(name => `https://${name}.jsdelivr.net`);
const ADMIN_SCRIPTS = ['/npm/@keeex/qrcodejs-kx@1.0.2/qrcode.min.js', '/npm/leaflet@1.9.4/dist/leaflet.js'];

export const LOGIN_PAGE = {
	name: 'login',
	path: 'login/index.html',
	sha256: '0f8236372c181e07285ae580081fb7466a7e49c5295115ad9ce0f94cf3e52115',
	transform: explainLoginFailures,
	csp: "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
};
export const ADMIN_PAGE = {
	name: 'admin',
	path: 'admin/index.html',
	sha256: 'c94d2aac1529d158b5991b8260f725a9b63f9f79f9300583cf6bbd7d79a7e38b',
	// The page's own network tests need arbitrary HTTPS connections, but the only
	// external scripts it may run are these two version-pinned libraries.
	csp: `script-src 'unsafe-inline' ${CDN_MIRRORS.flatMap(host => ADMIN_SCRIPTS.map(path => host + path)).join(' ')}; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`
};

const verifiedPages = new Map();

// Hash the raw bytes so the constants match `shasum -a 256`, including any byte order mark.
async function matchesHash(bytes, sha256) {
	const hash = await crypto.subtle.digest('SHA-256', bytes);
	return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('') === sha256;
}

// The upstream page shows only a status code for every rejected login.
export function explainLoginFailures(html) {
	return html.replace("'登录失败，请重试 (' + response.status + ')'",
		"response.status === 429 ? '尝试次数过多，请一分钟后再试' : response.status === 401 ? '密码错误，请重试' : $&");
}

function remember(page, bytes) {
	const html = new TextDecoder().decode(bytes);
	verifiedPages.set(page.sha256, html);
	return html;
}

async function loadVerifiedPage(page, env, ctx) {
	if (verifiedPages.has(page.sha256)) return verifiedPages.get(page.sha256);
	const storageKey = `admin-page:${page.name}:${page.sha256}`;
	const stored = await env.KV.get(storageKey, 'arrayBuffer');
	if (stored && await matchesHash(stored, page.sha256)) {
		return remember(page, stored);
	}
	for (const source of [`https://raw.githubusercontent.com/${REPOSITORY}/${COMMIT}/`, `https://cdn.jsdelivr.net/gh/${REPOSITORY}@${COMMIT}/`]) {
		try {
			const response = await fetch(source + page.path, { signal: AbortSignal.timeout(10000) });
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			const bytes = await response.arrayBuffer();
			if (!await matchesHash(bytes, page.sha256)) throw new Error('SHA-256 mismatch');
			ctx.waitUntil(env.KV.put(storageKey, bytes));
			return remember(page, bytes);
		} catch (error) {
			console.error(`Rejected ${page.name} page from ${new URL(source).host}: ${error.message}`);
		}
	}
	return null;
}

export async function serveVerifiedPage(page, env, ctx) {
	const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY' };
	let html = null;
	try { html = await loadVerifiedPage(page, env, ctx); }
	catch (error) { console.error(`Cannot read the stored ${page.name} page: ${error.message}`); }
	if (html === null) return new Response('管理頁面暫時無法載入或未通過完整性驗證，請稍後再試。', { status: 502, headers: { ...headers, 'Content-Type': 'text/plain;charset=utf-8' } });
	return new Response(page.transform ? page.transform(html) : html, { headers: { ...headers, 'Content-Type': 'text/html;charset=utf-8', 'Content-Security-Policy': page.csp } });
}
