import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { INTERCEPT_HOSTS } from "../src/protocol/constants.mjs";

/**
 * 一键生成严格符合 Apple iOS 13+ TLS 信任规范的自签 CA 根证书与服务端多域名 SAN 证书：
 * - CA 根证书：RSA 2048, SHA-256, 有效期 3650 天, basicConstraints=critical,CA:TRUE
 * - 服务端证书：RSA 2048, SHA-256, 有效期 365 天（严格 <= 398 天，避免 iOS 拒绝！）,
 *   含完整 subjectAltName (DNS + 可选局域网/公网 IP) 与 extendedKeyUsage=serverAuth
 *
 * 用法：
 *   node scripts/generate-certs.mjs [--out ./certs] [--extra-dns example.com] [--extra-ip 192.168.1.10] [--force-ca]
 */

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
	throw new Error("未找到 OpenSSL 可执行文件，请确认系统已安装 OpenSSL 或 Git for Windows。");
}

function parseCli(argv) {
	const opts = {
		outDir: resolve(process.cwd(), "certs"),
		extraDns: [],
		extraIps: ["127.0.0.1"],
		forceCa: false,
		caName: "Siri LLM Proxy Root CA",
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--out" && argv[i + 1]) opts.outDir = resolve(process.cwd(), argv[++i]);
		else if (arg === "--extra-dns" && argv[i + 1]) opts.extraDns.push(...argv[++i].split(",").map(s => s.trim()).filter(Boolean));
		else if (arg === "--extra-ip" && argv[i + 1]) opts.extraIps.push(...argv[++i].split(",").map(s => s.trim()).filter(Boolean));
		else if (arg === "--ca-name" && argv[i + 1]) opts.caName = argv[++i];
		else if (arg === "--force-ca") opts.forceCa = true;
	}
	return opts;
}

export function generateCerts(opts) {
	const openssl = findOpenSsl();
	mkdirSync(opts.outDir, { recursive: true });

	const caKey = join(opts.outDir, "ca.key");
	const caCrt = join(opts.outDir, "ca.crt");
	const caExt = join(opts.outDir, "ca.ext.cnf");

	const srvKey = join(opts.outDir, "server.key");
	const srvCsr = join(opts.outDir, "server.csr");
	const srvCrt = join(opts.outDir, "server.crt");
	const srvExt = join(opts.outDir, "server.ext.cnf");

	const run = args => execFileSync(openssl, args, { stdio: "pipe" });

	// 1. 生成或复用自签 CA 根证书（保留已有 CA 可避免每次重签服务端证书都要重新在手机上信任 CA）
	if (opts.forceCa || !existsSync(caKey) || !existsSync(caCrt)) {
		writeFileSync(
			caExt,
			[
				"[req]",
				"distinguished_name = dn",
				"x509_extensions = v3_ca",
				"prompt = no",
				"",
				"[dn]",
				`CN = ${opts.caName}`,
				"O = Siri LLM Proxy",
				"C = CN",
				"",
				"[v3_ca]",
				"subjectKeyIdentifier = hash",
				"authorityKeyIdentifier = keyid:always,issuer",
				"basicConstraints = critical, CA:TRUE, pathlen:0",
				"keyUsage = critical, digitalSignature, cRLSign, keyCertSign",
			].join("\n"),
			"utf8",
		);
		run(["genrsa", "-out", caKey, "2048"]);
		run(["req", "-x509", "-new", "-nodes", "-key", caKey, "-sha256", "-days", "3650", "-out", caCrt, "-config", caExt]);
		unlinkSync(caExt);
		console.log(`[certs] 已生成新的自签 CA 根证书：${caCrt}`);
	} else {
		console.log(`[certs] 复用已有 CA 根证书：${caCrt}（如需重新生成请加 --force-ca）`);
	}

	// 2. 生成服务端 SAN 证书（严格 365 天有效期 <= 398 天 Apple 规范）
	const dnsList = [...new Set([...INTERCEPT_HOSTS, "localhost", ...opts.extraDns])];
	const ipList = [...new Set(opts.extraIps)];
	const sanLines = [
		...dnsList.map((d, idx) => `DNS.${idx + 1} = ${d}`),
		...ipList.map((ip, idx) => `IP.${idx + 1} = ${ip}`),
	];

	writeFileSync(
		srvExt,
		[
			"basicConstraints = critical, CA:FALSE",
			"keyUsage = critical, digitalSignature, keyEncipherment",
			"extendedKeyUsage = serverAuth",
			"subjectKeyIdentifier = hash",
			"authorityKeyIdentifier = keyid,issuer",
			"subjectAltName = @alt_names",
			"",
			"[alt_names]",
			...sanLines,
		].join("\n"),
		"utf8",
	);

	run(["genrsa", "-out", srvKey, "2048"]);
	run(["req", "-new", "-key", srvKey, "-subj", `/CN=${INTERCEPT_HOSTS[0]}/O=Siri LLM Proxy/C=CN`, "-out", srvCsr]);
	run([
		"x509",
		"-req",
		"-in",
		srvCsr,
		"-CA",
		caCrt,
		"-CAkey",
		caKey,
		"-CAcreateserial",
		"-out",
		srvCrt,
		"-days",
		"365",
		"-sha256",
		"-extfile",
		srvExt,
	]);

	unlinkSync(srvCsr);
	unlinkSync(srvExt);

	console.log(`[certs] 已生成服务端 SAN 证书：${srvCrt}（有效期 365 天，符合 iOS 13+ 规范）`);
	console.log(`[certs] SAN DNS: ${dnsList.join(", ")}`);
	console.log(`[certs] SAN IP : ${ipList.join(", ")}`);

	return { caCrt, caKey, srvCrt, srvKey };
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("generate-certs.mjs")) {
	const opts = parseCli(process.argv.slice(2));
	generateCerts(opts);
}
