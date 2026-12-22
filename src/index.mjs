import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import { loadConfig, loadDotEnv, maskKey } from "./config.mjs";
import { createDohHandler } from "./doh.mjs";
import { Logger } from "./logger.mjs";
import { createProxyApp } from "./server.mjs";

loadDotEnv();
const config = loadConfig();
const logger = new Logger({ dir: config.logDir, level: config.logLevel, console: true });

if (!existsSync(config.server.certFile) || !existsSync(config.server.keyFile)) {
	logger.error(`找不到 TLS 证书文件：${config.server.certFile} 或 ${config.server.keyFile}`);
	logger.error("请先运行：node scripts/generate-certs.mjs");
	process.exit(1);
}

if (!config.llm.apiKey && !config.llm.gcpSaFile) {
	logger.warn("未检测到模型 API Key 或 GCP 服务账号凭据！Siri 对话将提示未配置密钥。");
}

let dohHandler = null;
let dohOption = null;
const hasDohTls = Boolean(
	config.doh.enabled &&
		config.doh.tlsCertFile &&
		config.doh.tlsKeyFile &&
		existsSync(config.doh.tlsCertFile) &&
		existsSync(config.doh.tlsKeyFile),
);

if (config.doh.enabled) {
	dohHandler = createDohHandler({
		secretPath: config.doh.secretPath,
		rewriteIp: config.doh.rewriteIp,
		upstreamDns: config.server.upstreamDns,
		profileDownload: config.doh.profilePath
			? {
					path: config.doh.profilePath,
					file: config.doh.profileFile,
					expiresAt: config.doh.profileExpiresAt,
				}
			: null,
		logger,
	});
	if (config.doh.domain && hasDohTls) {
		dohOption = {
			domain: config.doh.domain,
			cert: readFileSync(config.doh.tlsCertFile),
			key: readFileSync(config.doh.tlsKeyFile),
			handler: dohHandler,
		};
	}
}

const { server } = createProxyApp({ config, logger, dohOption });

server.listen(config.server.port, config.server.host, () => {
	logger.info(`=== siri-llm-proxy HTTPS (HTTP/2 + HTTP/1.1) 反向代理已启动 ===`);
	logger.info(`监听地址：https://${config.server.host}:${config.server.port}`);
	logger.info(
		`模型配置：${config.llm.label} (${config.llm.displayModel || config.llm.model}) | Vision=${config.llm.vision} | Image=${config.image.enabled ? config.image.model : "off"} | Auth=${config.llm.gcpSaFile ? "GCP-SA" : maskKey(config.llm.apiKey)}`,
	);
	logger.info(`接管开关：chat=${config.features.chat} compose=${config.features.compose} vision=${config.features.vision} account=${config.features.account}`);
	logger.info(`公共 DNS（防透传死循环）：${config.server.upstreamDns.join(", ")}`);
	logger.info(`日志目录：${config.logDir}`);
	if (dohOption) {
		logger.info(`443 同端口 SNI DoH 已挂载：https://${dohOption.domain}${config.doh.secretPath} -> 改写 IP=${config.doh.rewriteIp || "(未设置)"}`);
	}
	if (config.security.allowedSubs.size > 0) {
		logger.info(`安全防护：已启用千问账号 sub 白名单（${config.security.allowedSubs.size} 个）`);
	} else {
		logger.info(`安全防护：速率限制 ${config.security.rateLimitRpm} rpm | iOS UA 校验=${config.security.requireIosUa}`);
	}
});

let dohServer = null;
if (config.doh.enabled && dohHandler && config.doh.port !== config.server.port) {
	if (hasDohTls) {
		dohServer = http2.createSecureServer(
			{
				cert: readFileSync(config.doh.tlsCertFile),
				key: readFileSync(config.doh.tlsKeyFile),
				minVersion: "TLSv1.2",
				allowHTTP1: true,
			},
			dohHandler,
		);
		dohServer.listen(config.doh.port, config.doh.host, () => {
			logger.info(`备用 DoH (HTTP/2 + HTTP/1.1) 已启动：https://${config.doh.host}:${config.doh.port}${config.doh.secretPath}`);
		});
	} else {
		dohServer = http.createServer(dohHandler);
		dohServer.listen(config.doh.port, config.doh.host, () => {
			logger.info(`自建 DoH (HTTP 后端) 已启动：http://${config.doh.host}:${config.doh.port}${config.doh.secretPath}`);
		});
	}
}

function shutdown(signal) {
	logger.info(`收到 ${signal}，正在优雅关闭服务...`);
	server.close(() => {
		if (dohServer) {
			dohServer.close(() => process.exit(0));
		} else {
			process.exit(0);
		}
	});
	setTimeout(() => process.exit(0), 5000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
