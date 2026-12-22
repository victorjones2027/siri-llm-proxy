import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const LEVELS = {
	OFF: 0,
	ERROR: 1,
	WARN: 2,
	INFO: 3,
	DEBUG: 4,
	ALL: 5,
};

/** 简单脱敏：防止任何 API Key 或 Bearer Token 意外落盘 */
function sanitize(text) {
	return String(text)
		.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-***")
		.replace(/\bAIza[A-Za-z0-9_-]{16,}\b/g, "AIza***")
		.replace(/\bAQ\.[A-Za-z0-9._-]{16,}\b/g, "AQ.***")
		.replace(/\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi, "Bearer ***");
}

function formatDate(date = new Date()) {
	const pad = n => String(n).padStart(2, "0");
	return {
		day: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
		stamp: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${String(date.getMilliseconds()).padStart(3, "0")}`,
	};
}

export class Logger {
	/**
	 * @param {{ dir?: string, level?: string, console?: boolean }} [options]
	 */
	constructor({ dir = "", level = "INFO", console: toConsole = true } = {}) {
		this.dir = dir;
		this.level = LEVELS[String(level).toUpperCase()] ?? LEVELS.INFO;
		this.toConsole = toConsole;
		this.fileReady = false;
		if (this.dir) {
			try {
				mkdirSync(this.dir, { recursive: true });
				this.fileReady = true;
			} catch (err) {
				process.stderr.write(`[Logger] 无法创建日志目录 ${this.dir}: ${err?.message ?? err}\n`);
			}
		}
	}

	write(levelName, message, meta) {
		const num = LEVELS[levelName] ?? LEVELS.INFO;
		if (this.level < num || this.level === LEVELS.OFF) return;
		const { day, stamp } = formatDate();
		const suffix = meta !== undefined ? ` ${typeof meta === "string" ? meta : JSON.stringify(meta)}` : "";
		const line = sanitize(`[${stamp}] [${levelName.padEnd(5)}] ${message}${suffix}`);
		if (this.toConsole) {
			const stream = num <= LEVELS.ERROR ? process.stderr : process.stdout;
			stream.write(`${line}\n`);
		}
		if (this.fileReady && this.dir) {
			try {
				appendFileSync(join(this.dir, `proxy-${day}.log`), `${line}\n`, "utf8");
			} catch {
				// 写日志失败不阻塞主请求链路
			}
		}
	}

	error(msg, meta) {
		this.write("ERROR", msg, meta);
	}
	warn(msg, meta) {
		this.write("WARN", msg, meta);
	}
	info(msg, meta) {
		this.write("INFO", msg, meta);
	}
	debug(msg, meta) {
		this.write("DEBUG", msg, meta);
	}
}
