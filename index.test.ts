import { describe, expect, it } from "bun:test";
import { apiOrigin, type Config, fetchReport, login, parseConfig, renewal } from "./index";

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString();

const max: Config = { name: "Pass Max", planUsd: 1500, purchasedAt: at("2026-12-28T14:30:00Z") };
const row = { input_tokens: 3_000_000, cached_input_tokens: 1_000_000, output_tokens: 1_000_000 };

async function report(
	config: Config,
	now: string,
	body: unknown = { data: [row] },
	status = 200,
	params: Parameters<typeof fetchReport>[3] = {},
) {
	let url = "";
	const result = await fetchReport(config, "k", at(now), params, {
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

	it("turns to warning at 80% and to exhausted at 100%", async () => {
		const status = async (output_tokens: number) => {
			const data = [{ input_tokens: 0, cached_input_tokens: 0, output_tokens }];
			return (await report(max, "2027-01-10T00:00:00Z", { data })).limits[0].status;
		};
		// 1.25 billion output tokens cost the whole $1,500.
		expect(await status(990_000_000)).toBe("ok");
		expect(await status(1_000_000_000)).toBe("warning");
		expect(await status(1_250_000_000)).toBe("exhausted");
	});

	it("names the plan, and the account when there is a login", async () => {
		const now = "2027-01-10T00:00:00Z";
		expect((await report(max, now)).metadata).toEqual({ subscriptionPlan: "Pass Max" });
		const credential = { email: "you@example.com" };
		expect((await report(max, now, undefined, 200, { credential })).metadata).toEqual({
			subscriptionPlan: "Pass Max",
			email: "you@example.com",
		});
	});

	it("reports zero without traffic and fails on bad answers", async () => {
		expect((await report(max, "2027-01-10T00:00:00Z", { data: [] })).limits[0].amount.used).toBe(0);
		expect(report(max, "2027-01-10T00:00:00Z", { data: [{}] })).rejects.toThrow("cached_input_tokens");
		expect(report(max, "2027-01-10T00:00:00Z", {})).rejects.toThrow("no data");
		expect(report(max, "2027-01-10T00:00:00Z", {}, 401)).rejects.toThrow("HTTP 401");
	});
});

describe("login", () => {
	const API_KEY = "tm_vk_mine_secret";
	const MANAGEMENT_KEY = "tm_mk_test";

	function signIn(apiKey: string, management: string, keysStatus = 200) {
		const answers = [apiKey, management];
		return login({
			onAuth() {},
			onPrompt: async () => answers.shift() ?? "",
			fetch: async (url, init) => {
				expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${MANAGEMENT_KEY}`);
				const { pathname, searchParams } = new URL(url);
				if (pathname === "/v1/members") {
					return Response.json({
						data: [
							{ email: "member@example.com", role: "member", status: "active" },
							{ email: "former@example.com", role: "owner", status: "removed" },
							{ email: "you@example.com", role: "owner", status: "active" },
						],
					});
				}
				const page =
					searchParams.get("cursor") === "p&2"
						? { data: [{ key_prefix: "tm_vk_mine" }], next_cursor: null }
						: { data: [{ key_prefix: "tm_vk_other" }, { key_prefix: null }], next_cursor: "p&2" };
				return Response.json(page, { status: keysStatus });
			},
		});
	}

	it("finds the key on a later page and returns both keys and the owner's email", async () => {
		const credentials = await signIn(` ${API_KEY}\n`, ` ${MANAGEMENT_KEY} `);
		expect(credentials).toMatchObject({ access: API_KEY, refresh: MANAGEMENT_KEY, email: "you@example.com" });
		expect(credentials.expires).toBeGreaterThan(Date.now());
	});

	it("rejects swapped keys, keys of another organization and a refused management key", async () => {
		await expect(signIn(MANAGEMENT_KEY, MANAGEMENT_KEY)).rejects.toThrow("must start with tm_vk_");
		await expect(signIn(API_KEY, API_KEY)).rejects.toThrow("must start with tm_mk_");
		await expect(signIn("tm_vk_stranger", MANAGEMENT_KEY)).rejects.toThrow("does not belong");
		await expect(signIn(API_KEY, MANAGEMENT_KEY, 401)).rejects.toThrow("RouterPlus /v1/keys: HTTP 401");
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
