import { describe, expect, it } from "bun:test";
import { apiOrigin, type Config, fetchReport, parseConfig, renewal } from "./index";

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString();

const max: Config = { name: "Pass Max", planUsd: 1500, purchasedAt: at("2026-12-28T14:30:00Z") };
const row = { input_tokens: 3_000_000, cached_input_tokens: 1_000_000, output_tokens: 1_000_000 };

async function report(config: Config, now: string, body: unknown = { data: [row] }, status = 200) {
	let url = "";
	const result = await fetchReport(config, "k", at(now), {}, {
		fetch: async u => {
			url = u;
			return Response.json(body, { status });
		},
	});
	return { ...result, query: new URL(url).searchParams };
}

describe("renewal", () => {
	it("keeps the purchase day, or the last day of a shorter month", () => {
		const bought = at("2027-01-31T10:00:00Z");
		expect([1, 2, 3, 13].map(n => iso(renewal(bought, n)))).toEqual([
			"2027-02-28T10:00:00.000Z",
			"2027-03-31T10:00:00.000Z",
			"2027-04-30T10:00:00.000Z",
			"2028-02-29T10:00:00.000Z",
		]);
	});
});

describe("fetchReport", () => {
	it("prices uncached input, cached input and output", async () => {
		const { limits } = await report(max, "2027-01-10T00:00:00Z");
		expect(limits).toHaveLength(1);
		expect(limits[0].amount.used).toBeCloseTo(2 * 0.3 + 0.006 + 1.2, 10);
	});

	it("starts a new period at the renewal time", async () => {
		const before = await report(max, "2027-01-28T14:29:59Z");
		expect(before.query.get("from")).toBe("2026-12-28");
		const after = await report(max, "2027-01-28T14:30:00Z");
		expect(after.query.get("from")).toBe("2027-01-28");
		expect(iso(after.limits[0].window.resetsAt)).toBe("2027-02-28T14:30:00.000Z");
	});

	it("shows the 20% cap only in the first 24 hours", async () => {
		const first = await report(max, "2026-12-29T14:29:59Z");
		expect(first.limits.map(l => l.amount.limit)).toEqual([1500, 300]);
		expect((await report(max, "2026-12-29T14:30:00Z")).limits).toHaveLength(1);
	});

	it("drops a carried-over allowance at the first renewal", async () => {
		const upgraded = { ...max, allowanceUsd: 1600 };
		expect((await report(upgraded, "2026-12-28T15:00:00Z")).limits.map(l => l.amount.limit)).toEqual([1600]);
		expect((await report(upgraded, "2027-02-01T00:00:00Z")).limits[0].amount.limit).toBe(1500);
	});

	it("reports zero without traffic and fails on bad answers", async () => {
		expect((await report(max, "2027-01-10T00:00:00Z", { data: [] })).limits[0].amount.used).toBe(0);
		expect(report(max, "2027-01-10T00:00:00Z", { data: [{}] })).rejects.toThrow("cached_input_tokens");
		expect(report(max, "2027-01-10T00:00:00Z", {})).rejects.toThrow("no data");
		expect(report(max, "2027-01-10T00:00:00Z", {}, 401)).rejects.toThrow("HTTP 401");
	});
});

describe("parseConfig", () => {
	const now = at("2027-01-01T00:00:00Z");
	const purchasedAt = "2026-12-28T21:30:00+07:00";

	it("reads the plan and the offset", () => {
		const config = parseConfig({ plan: "max", purchasedAt }, now);
		expect(config.planUsd).toBe(1500);
		expect(iso(config.purchasedAt)).toBe("2026-12-28T14:30:00.000Z");
	});

	it("rejects unknown plans, times without an offset, future times and bad allowances", () => {
		expect(() => parseConfig({ plan: "ultra", purchasedAt }, now)).toThrow('"plan"');
		expect(() => parseConfig({ plan: "max", purchasedAt: "2026-12-28T21:30:00" }, now)).toThrow('"purchasedAt"');
		expect(() => parseConfig({ plan: "max", purchasedAt: "2028-01-01T00:00:00Z" }, now)).toThrow('"purchasedAt"');
		expect(() => parseConfig({ plan: "max", purchasedAt, allowanceUsd: 0 }, now)).toThrow('"allowanceUsd"');
	});
});

describe("apiOrigin", () => {
	it("follows RouterPlus regions and never sends the key elsewhere", () => {
		expect(apiOrigin("https://api-in.routerplus.com/v1")).toBe("https://api-in.routerplus.com");
		for (const url of [undefined, "http://api.routerplus.com/v1", "https://routerplus.com.evil.test/v1", "https://proxy.test/v1"]) {
			expect(apiOrigin(url)).toBe("https://api.routerplus.com");
		}
	});
});
