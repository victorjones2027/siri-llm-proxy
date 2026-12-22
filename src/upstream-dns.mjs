import { Resolver } from "node:dns/promises";

/**
 * 独立公共 DNS 解析器：透明透传真实千问上游时强制绕过系统/本地 DoH 改写，杜绝 DNS 死循环。
 */
export class UpstreamDnsResolver {
	constructor({ servers = ["223.5.5.5", "119.29.29.29"], ttlMs = 120_000, logger } = {}) {
		this.servers = servers;
		this.ttlMs = ttlMs;
		this.logger = logger;
		this.resolver = new Resolver();
		this.resolver.setServers(this.servers);
		/** @type {Map<string, { addresses: string[], expiresAt: number }>} */
		this.cache = new Map();
	}

	async resolveIPv4(hostname) {
		const cached = this.cache.get(hostname);
		if (cached && cached.expiresAt > Date.now() && cached.addresses.length > 0) {
			return cached.addresses[0];
		}
		const records = await this.resolver.resolve4(hostname, { ttl: true });
		if (!records || records.length === 0) {
			throw new Error(`公共 DNS (${this.servers.join(",")}) 无法解析 ${hostname}`);
		}
		const minTtlSec = Math.max(30, Math.min(...records.map(r => r.ttl || 60)));
		const addresses = records.map(r => r.address);
		this.cache.set(hostname, {
			addresses,
			expiresAt: Date.now() + Math.min(this.ttlMs, minTtlSec * 1000),
		});
		this.logger?.debug(`公共 DNS 解析 ${hostname} -> ${addresses[0]} (TTL ${minTtlSec}s)`);
		return addresses[0];
	}
}
