import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * 一键生成 iOS .mobileconfig 描述文件：
 * 1. 可打包「自签 CA 根证书」（com.apple.security.root）
 * 2. 可同时打包「DoH 加密 DNS 配置」（com.apple.dnsSettings.managed，免付费代理 App，Wi-Fi + 5G 蜂窝全局生效！）
 *
 * 用法：
 *   # 完整版（DoH + CA 根证书合二为一）：
 *   node scripts/generate-mobileconfig.mjs --ca ./certs/ca.crt --doh-url https://edge.example.com/q/xxx --server-ip 203.0.113.10 --out ./siri-llm-proxy.mobileconfig
 *
 *   # 仅安装 CA 根证书（局域网测试用）：
 *   node scripts/generate-mobileconfig.mjs --ca ./certs/ca.crt --out ./siri-llm-ca.mobileconfig
 */

function xmlEscape(str) {
	return String(str)
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");
}

function pemToBase64Der(pemText) {
	const stripped = pemText
		.replace(/-----BEGIN CERTIFICATE-----/g, "")
		.replace(/-----END CERTIFICATE-----/g, "")
		.replace(/\s+/g, "");
	// 按 64 字符换行更符合 Apple plist 惯例
	return stripped.match(/.{1,64}/g)?.join("\n\t\t\t") ?? stripped;
}

function parseCli(argv) {
	const opts = {
		caFile: resolve(process.cwd(), "certs/ca.crt"),
		dohUrl: "",
		serverIps: [],
		outFile: resolve(process.cwd(), "siri-llm-proxy.mobileconfig"),
		profileName: "Siri DeepSeek 代理配置",
		orgName: "Siri LLM Proxy",
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--ca" && argv[i + 1]) opts.caFile = resolve(process.cwd(), argv[++i]);
		else if (arg === "--doh-url" && argv[i + 1]) opts.dohUrl = argv[++i].trim();
		else if (arg === "--server-ip" && argv[i + 1]) opts.serverIps.push(...argv[++i].split(",").map(s => s.trim()).filter(Boolean));
		else if (arg === "--out" && argv[i + 1]) opts.outFile = resolve(process.cwd(), argv[++i]);
		else if (arg === "--name" && argv[i + 1]) opts.profileName = argv[++i];
	}
	return opts;
}

export function buildMobileConfig({ caPem, dohUrl = "", serverIps = [], profileName = "Siri DeepSeek 代理配置", orgName = "Siri LLM Proxy" }) {
	const payloads = [];

	if (caPem) {
		const derB64 = pemToBase64Der(caPem);
		payloads.push(`		<dict>
			<key>PayloadCertificateFileName</key>
			<string>siri-llm-proxy-ca.cer</string>
			<key>PayloadContent</key>
			<data>
			${derB64}
			</data>
			<key>PayloadDescription</key>
			<string>Siri LLM Proxy 自签根证书（安装后请在 设置 &gt; 通用 &gt; 关于本机 &gt; 证书信任设置 中开启完全信任）</string>
			<key>PayloadDisplayName</key>
			<string>Siri LLM Proxy Root CA</string>
			<key>PayloadIdentifier</key>
			<string>com.sirillmproxy.cert.${randomUUID()}</string>
			<key>PayloadType</key>
			<string>com.apple.security.root</string>
			<key>PayloadUUID</key>
			<string>${randomUUID().toUpperCase()}</string>
			<key>PayloadVersion</key>
			<integer>1</integer>
		</dict>`);
	}

	if (dohUrl) {
		const ipEntries = serverIps.map(ip => `\t\t\t\t\t<string>${xmlEscape(ip)}</string>`).join("\n");
		const serverAddressesBlock = serverIps.length
			? `\n\t\t\t\t<key>ServerAddresses</key>\n\t\t\t\t<array>\n${ipEntries}\n\t\t\t\t</array>`
			: "";
		payloads.push(`		<dict>
			<key>DNSSettings</key>
			<dict>
				<key>DNSProtocol</key>
				<string>HTTPS</string>
				<key>ServerURL</key>
				<string>${xmlEscape(dohUrl)}</string>${serverAddressesBlock}
			</dict>
			<key>PayloadDescription</key>
			<string>通过自建 DoH 将千问域名指向私有 DeepSeek 反代服务（Wi-Fi 与蜂窝网络均生效）</string>
			<key>PayloadDisplayName</key>
			<string>Siri LLM Proxy DoH</string>
			<key>PayloadIdentifier</key>
			<string>com.apple.dnsSettings.managed.sirillmproxy</string>
			<key>PayloadType</key>
			<string>com.apple.dnsSettings.managed</string>
			<key>PayloadUUID</key>
			<string>${randomUUID().toUpperCase()}</string>
			<key>PayloadVersion</key>
			<integer>1</integer>
		</dict>`);
	}

	const descParts = [];
	if (caPem) descParts.push("安装自签根证书");
	if (dohUrl) descParts.push("启用自建 DoH DNS 引导");

	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>PayloadContent</key>
	<array>
${payloads.join("\n")}
	</array>
	<key>PayloadDescription</key>
	<string>${xmlEscape(descParts.join(" + ") || "Siri LLM Proxy 描述文件")}</string>
	<key>PayloadDisplayName</key>
	<string>${xmlEscape(profileName)}</string>
	<key>PayloadIdentifier</key>
	<string>com.sirillmproxy.profile.${randomUUID()}</string>
	<key>PayloadOrganization</key>
	<string>${xmlEscape(orgName)}</string>
	<key>PayloadRemovalDisallowed</key>
	<false/>
	<key>PayloadType</key>
	<string>Configuration</string>
	<key>PayloadUUID</key>
	<string>${randomUUID().toUpperCase()}</string>
	<key>PayloadVersion</key>
	<integer>1</integer>
</dict>
</plist>
`;
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("generate-mobileconfig.mjs")) {
	const opts = parseCli(process.argv.slice(2));
	const caPem = existsSync(opts.caFile) ? readFileSync(opts.caFile, "utf8") : "";
	if (!caPem && !opts.dohUrl) {
		console.error("[mobileconfig] 错误：未找到 CA 证书且未指定 --doh-url。请先运行 node scripts/generate-certs.mjs");
		process.exit(1);
	}
	const xml = buildMobileConfig({
		caPem,
		dohUrl: opts.dohUrl,
		serverIps: opts.serverIps,
		profileName: opts.profileName,
		orgName: opts.orgName,
	});
	writeFileSync(opts.outFile, xml, "utf8");
	console.log(`[mobileconfig] 已生成 iOS 描述文件：${opts.outFile}`);
	console.log(`[mobileconfig] 包含内容：CA根证书=${Boolean(caPem)} | DoH=${opts.dohUrl || "未配置"}`);
}
