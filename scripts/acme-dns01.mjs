import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * 零依赖纯 Node.js ACME v2 (Let's Encrypt) DNS-01 证书签发工具。
 * 分为两步（非交互，便于配合 Cloudflare API 自动完成 DNS-01 验证，绕开国内 80 端口限制）：
 *   1) node scripts/acme-dns01.mjs init --domain doh.example.com --email admin@example.com --out ./certs/doh
 *      -> 输出需要添加的 TXT 记录名与记录值，并保存状态到 state.json
 *   2) 添加完 TXT 记录后运行：
 *      node scripts/acme-dns01.mjs finalize --out ./certs/doh
 *      -> 触发 Let's Encrypt 校验并下载 fullchain.pem 与 privkey.pem
 */

const DIRECTORY_URL = "https://acme-v02.api.letsencrypt.org/directory";

const b64u = buf => Buffer.from(buf).toString("base64url");

function findOpenSsl() {
	const candidates =
		process.platform === "win32"
			? ["openssl", "C:\\Program Files\\Git\\usr\\bin\\openssl.exe", "C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe"]
			: ["openssl", "/usr/bin/openssl", "/usr/local/bin/openssl"];
	for (const bin of candidates) {
		try {
			execFileSync(bin, ["version"], { stdio: "pipe" });
			return bin;
		} catch {
			// continue
		}
	}
	throw new Error("未找到 OpenSSL");
}

function getAccountKey(outDir) {
	const keyPath = join(outDir, "acme-account.pem");
	if (existsSync(keyPath)) {
		const pem = readFileSync(keyPath, "utf8");
		return crypto.createPrivateKey(pem);
	}
	const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
	writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
	return privateKey;
}

function jwkOf(privateKey) {
	const pub = crypto.createPublicKey(privateKey).export({ format: "jwk" });
	// RFC 7638 canonical member order for EC key: crv, kty, x, y
	return { crv: pub.crv, kty: pub.kty, x: pub.x, y: pub.y };
}

function jwkThumbprint(jwk) {
	const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
	return crypto.createHash("sha256").update(canonical).digest("base64url");
}

async function createAcmeClient(privateKey) {
	const dirRes = await fetch(DIRECTORY_URL);
	if (!dirRes.ok) throw new Error(`拉取 ACME 目录失败: HTTP ${dirRes.status}`);
	const directory = await dirRes.json();
	const jwk = jwkOf(privateKey);
	let nonce = "";
	let kid = "";

	async function fetchNonce() {
		const res = await fetch(directory.newNonce, { method: "HEAD" });
		const n = res.headers.get("replay-nonce");
		if (!n) throw new Error("未获取到 ACME Replay-Nonce");
		return n;
	}

	async function signedRequest(url, payload) {
		if (!nonce) nonce = await fetchNonce();
		const protectedObj = {
			alg: "ES256",
			nonce,
			url,
			...(kid ? { kid } : { jwk }),
		};
		const protectedB64 = b64u(JSON.stringify(protectedObj));
		const payloadB64 = payload === "" ? "" : b64u(JSON.stringify(payload));
		const signingInput = `${protectedB64}.${payloadB64}`;
		const signature = crypto.sign("sha256", Buffer.from(signingInput), {
			key: privateKey,
			dsaEncoding: "ieee-p1363",
		});
		const body = JSON.stringify({
			protected: protectedB64,
			payload: payloadB64,
			signature: b64u(signature),
		});
		const res = await fetch(url, {
			method: "POST",
			headers: { "Content-Type": "application/jose+json" },
			body,
		});
		const nextNonce = res.headers.get("replay-nonce");
		if (nextNonce) nonce = nextNonce;
		const text = await res.text();
		let json = null;
		try {
			json = JSON.parse(text);
		} catch {
			// cert PEM response
		}
		if (!res.ok) {
			throw new Error(`ACME 请求失败 ${url} (${res.status}): ${text}`);
		}
		return { status: res.status, headers: res.headers, json, text };
	}

	return {
		directory,
		jwk,
		thumbprint: jwkThumbprint(jwk),
		setKid(v) {
			kid = v;
		},
		signedRequest,
	};
}

function generateDomainCsrDer(domain, outDir) {
	const openssl = findOpenSsl();
	const keyFile = join(outDir, "privkey.pem");
	const csrDerFile = join(outDir, "domain.csr.der");
	if (!existsSync(keyFile)) {
		execFileSync(openssl, ["ecparam", "-genkey", "-name", "prime256v1", "-out", keyFile], { stdio: "pipe" });
	}
	execFileSync(
		openssl,
		[
			"req",
			"-new",
			"-key",
			keyFile,
			"-subj",
			`/CN=${domain}`,
			"-addext",
			`subjectAltName=DNS:${domain}`,
			"-outform",
			"DER",
			"-out",
			csrDerFile,
		],
		{ stdio: "pipe" },
	);
	return readFileSync(csrDerFile);
}

function parseArgs(argv) {
	const cmd = argv[0];
	const opts = { domain: "", email: "", outDir: resolve(process.cwd(), "certs/doh") };
	for (let i = 1; i < argv.length; i++) {
		if (argv[i] === "--domain" && argv[i + 1]) opts.domain = argv[++i].trim();
		else if (argv[i] === "--email" && argv[i + 1]) opts.email = argv[++i].trim();
		else if (argv[i] === "--out" && argv[i + 1]) opts.outDir = resolve(process.cwd(), argv[++i]);
	}
	return { cmd, opts };
}

async function stepInit(opts) {
	if (!opts.domain) throw new Error("必须指定 --domain");
	mkdirSync(opts.outDir, { recursive: true });
	const accountKey = getAccountKey(opts.outDir);
	const client = await createAcmeClient(accountKey);

	const reg = await client.signedRequest(client.directory.newAccount, {
		termsOfServiceAgreed: true,
		...(opts.email ? { contact: [`mailto:${opts.email}`] } : {}),
	});
	const kid = reg.headers.get("location");
	if (!kid) throw new Error("未返回 ACME account location");
	client.setKid(kid);

	const orderRes = await client.signedRequest(client.directory.newOrder, {
		identifiers: [{ type: "dns", value: opts.domain }],
	});
	const orderUrl = orderRes.headers.get("location");
	const order = orderRes.json;
	const authzUrl = order.authorizations[0];
	const authzRes = await client.signedRequest(authzUrl, "");
	const authz = authzRes.json;

	const dnsChallenge = authz.challenges.find(c => c.type === "dns-01");
	if (!dnsChallenge) throw new Error("未找到 dns-01 challenge");

	const keyAuth = `${dnsChallenge.token}.${client.thumbprint}`;
	const txtValue = crypto.createHash("sha256").update(keyAuth).digest("base64url");
	const txtName = `_acme-challenge.${opts.domain}`;

	const state = {
		domain: opts.domain,
		kid,
		orderUrl,
		finalizeUrl: order.finalize,
		authzUrl,
		challengeUrl: dnsChallenge.url,
		authzStatus: authz.status,
		txtName,
		txtValue,
	};
	writeFileSync(join(opts.outDir, "state.json"), JSON.stringify(state, null, 2), "utf8");
	console.log(JSON.stringify(state, null, 2));
}

async function stepFinalize(opts) {
	const statePath = join(opts.outDir, "state.json");
	const state = JSON.parse(readFileSync(statePath, "utf8"));
	const accountKey = getAccountKey(opts.outDir);
	const client = await createAcmeClient(accountKey);
	client.setKid(state.kid);

	// 1. 触发 challenge 验证（若尚未 valid）
	const currentAuthz = (await client.signedRequest(state.authzUrl, "")).json;
	if (currentAuthz.status !== "valid") {
		await client.signedRequest(state.challengeUrl, {});
		for (let i = 0; i < 30; i++) {
			await new Promise(r => setTimeout(r, 2000));
			const check = (await client.signedRequest(state.authzUrl, "")).json;
			if (check.status === "valid") break;
			if (check.status === "invalid") {
				throw new Error(`DNS-01 校验失败：${JSON.stringify(check)}`);
			}
		}
	}

	// 2. 生成 CSR 并 finalize 订单
	const csrDer = generateDomainCsrDer(state.domain, opts.outDir);
	let order = (await client.signedRequest(state.orderUrl, "")).json;
	if (order.status === "ready") {
		order = (await client.signedRequest(state.finalizeUrl, { csr: b64u(csrDer) })).json;
	}

	for (let i = 0; i < 30 && order.status !== "valid"; i++) {
		await new Promise(r => setTimeout(r, 2000));
		order = (await client.signedRequest(state.orderUrl, "")).json;
		if (order.status === "invalid") throw new Error(`订单签发失败：${JSON.stringify(order)}`);
	}
	if (!order.certificate) throw new Error(`订单未返回证书 URL：${JSON.stringify(order)}`);

	// 3. 下载完整证书链 fullchain.pem
	const certRes = await client.signedRequest(order.certificate, "");
	const fullchainPath = join(opts.outDir, "fullchain.pem");
	writeFileSync(fullchainPath, certRes.text, "utf8");
	console.log(JSON.stringify({ ok: true, domain: state.domain, fullchainPath, privkeyPath: join(opts.outDir, "privkey.pem") }, null, 2));
}

const { cmd, opts } = parseArgs(process.argv.slice(2));
if (cmd === "init") {
	stepInit(opts).catch(err => {
		console.error(err);
		process.exit(1);
	});
} else if (cmd === "finalize") {
	stepFinalize(opts).catch(err => {
		console.error(err);
		process.exit(1);
	});
} else {
	console.error("用法: node scripts/acme-dns01.mjs <init|finalize> --domain <domain> --out <dir>");
	process.exit(1);
}
