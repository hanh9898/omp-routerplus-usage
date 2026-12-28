import { afterAll, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import routerplusUsage, {
	apiOrigin,
	type Config,
	fetchReport,
	login,
	parseConfig,
	renewal,
	suggestPlan,
} from "./index";

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString();

const max: Config = { plan: "max", name: "Pass Max", planUsd: 1500, purchasedAt: at("2026-12-28T14:30:00Z") };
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

	it("notes that the figure is an estimate and names days still being counted", async () => {
		const estimate = "Estimated from token usage; RouterPlus shows the exact figure under Billing";
		expect((await report(max, "2027-01-10T00:00:00Z")).notes).toEqual([estimate]);
		const partial = await report(max, "2027-01-10T00:00:00Z", {
			data: [row],
			incomplete_days: ["2027-01-09", "2027-01-10"],
		});
		expect(partial.notes).toEqual([
			estimate,
			"RouterPlus is still counting 2027-01-09, 2027-01-10; the real usage may be higher",
		]);
		expect((await report(max, "2027-01-10T00:00:00Z", { data: [row], incomplete_days: [] })).notes).toEqual([
			estimate,
		]);
	});
});

describe("login", () => {
	const API_KEY = "tm_vk_mine_secret";
	const MANAGEMENT_KEY = "tm_mk_test";
	const CREATED_AT = "2026-12-28T14:46:02.658Z";
	const dirs: string[] = [];

	afterAll(() => Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true }))));

	async function tempConfig() {
		const dir = await mkdtemp(join(tmpdir(), "routerplus-test-"));
		dirs.push(dir);
		return join(dir, "routerplus-usage.json");
	}

	interface SignInOptions {
		configPath: string;
		answers?: string[];
		keysStatus?: number;
		chatStatus?: number;
		remaining?: string | null;
		onPrompt?: (prompt: { message: string; placeholder?: string; allowEmpty?: boolean }) => void;
	}

	function signIn(apiKey: string, management: string, options: SignInOptions) {
		const answers = [apiKey, management, ...(options.answers ?? [])];
		return login(
			{
				onAuth() {},
				onPrompt: async prompt => {
					options.onPrompt?.(prompt);
					return answers.shift() ?? "";
				},
				fetch: async (url, init) => {
					const { pathname, searchParams } = new URL(url);
					if (pathname === "/v1/chat/completions") {
						expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${API_KEY}`);
						const headers = new Headers();
						if (options.remaining !== null) headers.set("x-tm-remaining-tpm", options.remaining ?? "29670659");
						return Response.json({}, { status: options.chatStatus ?? 200, headers });
					}
					expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${MANAGEMENT_KEY}`);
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
							? { data: [{ key_prefix: "tm_vk_mine", created_at: CREATED_AT }], next_cursor: null }
							: { data: [{ key_prefix: "tm_vk_other" }, { key_prefix: null }], next_cursor: "p&2" };
					return Response.json(page, { status: options.keysStatus ?? 200 });
				},
			},
			options.configPath,
		);
	}

	it("finds the key on a later page and returns both keys and the owner's email", async () => {
		const configPath = await tempConfig();
		const credentials = await signIn(` ${API_KEY}\n`, ` ${MANAGEMENT_KEY} `, { configPath, answers: ["", ""] });
		expect(credentials).toMatchObject({ access: API_KEY, refresh: MANAGEMENT_KEY, email: "you@example.com" });
		expect(credentials.expires).toBeGreaterThan(Date.now());
	});

	it("rejects swapped keys, keys of another organization and a refused management key", async () => {
		const configPath = await tempConfig();
		await expect(signIn(MANAGEMENT_KEY, MANAGEMENT_KEY, { configPath })).rejects.toThrow("must start with tm_vk_");
		await expect(signIn(API_KEY, API_KEY, { configPath })).rejects.toThrow("must start with tm_mk_");
		await expect(signIn("tm_vk_stranger", MANAGEMENT_KEY, { configPath })).rejects.toThrow("does not belong");
		await expect(signIn(API_KEY, MANAGEMENT_KEY, { configPath, keysStatus: 401 })).rejects.toThrow(
			"RouterPlus /v1/keys: HTTP 401",
		);
	});

	it("writes the suggested plan and the key's creation time on the first login", async () => {
		const configPath = await tempConfig();
		await signIn(API_KEY, MANAGEMENT_KEY, { configPath, answers: ["", ""] });
		expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ plan: "max", purchasedAt: CREATED_AT });
	});

	it("keeps the purchase time and the carried-over allowance on the same plan", async () => {
		const configPath = await tempConfig();
		const purchasedAt = "2026-12-20T00:00:00.000Z";
		await writeFile(configPath, JSON.stringify({ plan: "max", purchasedAt, allowanceUsd: 1600 }));
		await signIn(API_KEY, MANAGEMENT_KEY, { configPath, answers: ["", ""] });
		expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ plan: "max", purchasedAt, allowanceUsd: 1600 });
	});

	it("asks for a new start and the allowance when upgrading", async () => {
		const configPath = await tempConfig();
		await writeFile(configPath, JSON.stringify({ plan: "plus", purchasedAt: "2026-12-20T00:00:00.000Z" }));
		const prompts: { message: string; allowEmpty?: boolean }[] = [];
		await signIn(API_KEY, MANAGEMENT_KEY, {
			configPath,
			answers: ["", "2026-12-27 10:00", "1700"],
			onPrompt: prompt => prompts.push(prompt),
		});
		const start = prompts.find(prompt => prompt.message.startsWith("Start of the pass"));
		expect(start?.message).not.toContain("(empty:");
		expect(start?.allowEmpty).toBe(false);
		expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({
			plan: "max",
			purchasedAt: new Date(Date.parse("2026-12-27T10:00")).toISOString(),
			allowanceUsd: 1700,
		});
	});

	it("asks again after a bad plan and gives up after three tries", async () => {
		const configPath = await tempConfig();
		await signIn(API_KEY, MANAGEMENT_KEY, { configPath, answers: ["gold", "max", ""] });
		expect(JSON.parse(await readFile(configPath, "utf8")).plan).toBe("max");

		const rejected = await tempConfig();
		await expect(
			signIn(API_KEY, MANAGEMENT_KEY, { configPath: rejected, answers: ["gold", "gold", "gold"] }),
		).rejects.toThrow("The plan must be pass, plus or max");
		await expect(readFile(rejected, "utf8")).rejects.toThrow();
	});

	it("fails on a refused API key and asks the plan without a suggestion on other errors", async () => {
		const configPath = await tempConfig();
		await expect(
			signIn(API_KEY, MANAGEMENT_KEY, { configPath, chatStatus: 401, answers: ["max", ""] }),
		).rejects.toThrow("The API key was refused");

		const prompts: { message: string; allowEmpty?: boolean }[] = [];
		await signIn(API_KEY, MANAGEMENT_KEY, {
			configPath,
			chatStatus: 429,
			answers: ["max", ""],
			onPrompt: prompt => prompts.push(prompt),
		});
		const plan = prompts.find(prompt => prompt.message.startsWith("Plan:"));
		expect(plan?.message).toBe("Plan: pass, plus or max");
		expect(plan?.allowEmpty).toBe(false);
	});
});

describe("suggestPlan", () => {
	it("picks the smallest plan that covers the remaining tokens per minute", () => {
		expect(suggestPlan(undefined, 29_670_659)).toBe("max");
		expect(suggestPlan("max", 5_000_000)).toBe("max");
		expect(suggestPlan(undefined, 5_000_000)).toBe("pass");
		expect(suggestPlan(undefined, undefined)).toBeUndefined();
	});
});

describe("routerplusUsage", () => {
	async function register(modelsYml?: string) {
		const dir = await mkdtemp(join(tmpdir(), "routerplus-agent-"));
		if (modelsYml !== undefined) await writeFile(join(dir, "models.yml"), modelsYml);
		let config: Record<string, unknown> | undefined;
		await routerplusUsage({
			pi: { getAgentDir: () => dir },
			registerProvider(_name, value) {
				config = value as unknown as Record<string, unknown>;
			},
		});
		await rm(dir, { recursive: true, force: true });
		return config!;
	}

	it("registers the model when models.yml has no routerplus block", async () => {
		const config = await register();
		expect(config.models).toHaveLength(1);
		expect(config.baseUrl).toBe("https://api.routerplus.com/v1");
		expect(config.api).toBe("openai-completions");
	});

	it("leaves a routerplus block in models.yml alone", async () => {
		const config = await register("providers:\n  routerplus:\n    baseUrl: https://api.routerplus.com/v1\n");
		expect(config.models).toBeUndefined();
		expect(config.baseUrl).toBeUndefined();
		expect(config.api).toBeUndefined();
	});

	it("registers the model when models.yml has only other providers", async () => {
		const config = await register("providers:\n  other:\n    baseUrl: https://example.test/v1\n");
		expect(config.models).toHaveLength(1);
	});

	it("leaves models.yml alone when it cannot be parsed", async () => {
		const config = await register("providers: [\n");
		expect(config.models).toBeUndefined();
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
