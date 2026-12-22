/**
 * 「当前时间」说明（公历 + 星期 + 时区 + 农历），每次附在系统提示词最后。
 */

const pad = n => String(n).padStart(2, "0");
const WEEKDAYS = "日一二三四五六";

export function lunarDayName(day) {
	if (day === 10) return "初十";
	if (day === 20) return "二十";
	if (day === 30) return "三十";
	return ["初", "十", "廿"][Math.floor(day / 10)] + "一二三四五六七八九"[(day % 10) - 1];
}

function lunarText(date, timeZone) {
	try {
		const format = new Intl.DateTimeFormat("zh-CN-u-ca-chinese", {
			year: "numeric",
			month: "long",
			day: "numeric",
			timeZone,
		});
		if (format.resolvedOptions().calendar !== "chinese") return "";
		const parts = Object.fromEntries(format.formatToParts(date).map(part => [part.type, part.value]));
		const day = Number.parseInt(parts.day, 10);
		return parts.yearName && parts.month && day >= 1 && day <= 30 ? `${parts.yearName}年${parts.month}${lunarDayName(day)}` : "";
	} catch {
		return "";
	}
}

export function describeNow(date = new Date(), timeZone = "Asia/Shanghai") {
	try {
		const formatter = new Intl.DateTimeFormat("zh-CN", {
			timeZone,
			year: "numeric",
			month: "numeric",
			day: "numeric",
			weekday: "short",
			hour: "2-digit",
			minute: "2-digit",
			hour12: false,
			timeZoneName: "shortOffset",
		});
		const parts = Object.fromEntries(formatter.formatToParts(date).map(p => [p.type, p.value]));
		const utc = String(parts.timeZoneName || "GMT+8").replace(/^GMT/, "UTC");
		const weekday = String(parts.weekday || "").replace(/^周/, "星期");
		const lunar = lunarText(date, timeZone);
		return `当前时间：${parts.year}年${parts.month}月${parts.day}日 ${weekday} ${parts.hour}:${parts.minute}（${utc}，${timeZone}）${lunar ? `，农历${lunar}` : ""}。`;
	} catch {
		const offset = -date.getTimezoneOffset();
		const minutes = Math.abs(offset) % 60;
		const utc = `UTC${offset >= 0 ? "+" : "-"}${Math.floor(Math.abs(offset) / 60)}${minutes ? `:${pad(minutes)}` : ""}`;
		return `当前时间：${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 星期${WEEKDAYS[date.getDay()]} ${pad(date.getHours())}:${pad(date.getMinutes())}（${utc}）。`;
	}
}
