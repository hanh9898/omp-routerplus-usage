// Adds RouterPlus to `/login` and shows the Pass allowance in `omp usage` and
// `/usage`. With both, omp can leave RouterPlus before the allowance runs out.
//
// RouterPlus has no endpoint for the allowance itself, so this prices the
// token totals of GET /v1/activity at the pass rates.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const PROVIDER = "routerplus";
const MODEL = "deepseek/deepseek-v4.1-flash-1214";
const DEFAULT_ORIGIN = "https://api.routerplus.com";
const CONSOLE_KEYS_URL = "https://app.routerplus.com/console/keys";
const KEYCHAIN_SERVICE = "routerplus-management-key";
const CONFIG_PATH = join(homedir(), ".omp", "agent", "routerplus-usage.json");
const DAY_MS = 86_400_000;
// The first 24 hours after a purchase allow this share of the allowance.
const FIRST_DAY_SHARE = 0.2;
// USD per million tokens.
const RATE = { input: 0.3, cached: 0.006, output: 1.2 };

const PLANS = new Map([
	["pass", { name: "Pass", usd: 125 }],
	["plus", { name: "Pass Plus", usd: 260 }],
	["max", { name: "Pass Max", usd: 1500 }],
]);

export interface Config {
	name: string;
	planUsd: number;
	/** Set when an upgrade carried over what was left of the previous pass. */
	allowanceUsd?: number;
	purchasedAt: number;
}

interface UsageParams {
	baseUrl?: string;
	signal?: AbortSignal;
	credential?: { refreshToken?: string; email?: string };
}

interface UsageContext {
	fetch(url: string, init?: RequestInit): Promise<Response>;
}

interface LoginCallbacks {
	onAuth(info: { url: string; instructions?: string }): void;
	onPrompt(prompt: {
		message: string;
		placeholder?: string;
		allowEmpty?: boolean;
		secret?: boolean;
	}): Promise<string>;
	signal?: AbortSignal;
	fetch?: UsageContext["fetch"];
}

interface Credentials {
	access: string;
	refresh: string;
	expires: number;
	email: string;
}

interface ProviderHost {
	registerProvider(
		name: string,
		config: {
			oauth: { name: string; login(callbacks: LoginCallbacks): Promise<Credentials> };
			usage: {
				id: string;
				cacheVersion: number;
				validatesCredentials: boolean;
				fetchUsage(params: UsageParams, ctx: UsageContext): Promise<unknown>;
			};
		},
	): void;
}

const run = promisify(execFile);

function field(value: unknown, name: string): unknown {
	return value && typeof value === "object" ? Reflect.get(value, name) : undefined;
}

export function parseConfig(raw: unknown, now: number): Config {
	const planId = field(raw, "plan");
	const plan = typeof planId === "string" ? PLANS.get(planId) : undefined;
	if (!plan) throw new Error(`${CONFIG_PATH}: "plan" must be one of ${[...PLANS.keys()].join(", ")}`);

	const purchased = field(raw, "purchasedAt");
	// Without an offset the time would depend on the machine's time zone.
	const purchasedAt =
		typeof purchased === "string" && /T.*(Z|[+-]\d\d:\d\d)$/.test(purchased) ? Date.parse(purchased) : NaN;
	if (!(purchasedAt <= now)) {
		throw new Error(
			`${CONFIG_PATH}: "purchasedAt" must be a past time with an offset, like 2026-12-28T21:30:00+07:00`,
		);
	}

	const allowanceUsd = field(raw, "allowanceUsd");
	if (allowanceUsd !== undefined && !(typeof allowanceUsd === "number" && allowanceUsd > 0)) {
		throw new Error(`${CONFIG_PATH}: "allowanceUsd" must be a positive number`);
	}
	return { name: plan.name, planUsd: plan.usd, allowanceUsd, purchasedAt };
}

/** The renewal `months` after the purchase; day 31 becomes the last day of a shorter month. */
export function renewal(purchasedAt: number, months: number): number {
	const d = new Date(purchasedAt);
	const day = d.getUTCDate();
	d.setUTCDate(1);
	d.setUTCMonth(d.getUTCMonth() + months);
	const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
	d.setUTCDate(Math.min(day, lastDay));
	return d.getTime();
}

/** Only RouterPlus hosts may receive the management key, whatever models.yml points at. */
export function apiOrigin(baseUrl: string | undefined): string {
	if (!baseUrl || !URL.canParse(baseUrl)) return DEFAULT_ORIGIN;
	const url = new URL(baseUrl);
	return url.protocol === "https:" && url.hostname.endsWith(".routerplus.com") ? url.origin : DEFAULT_ORIGIN;
}

async function getJson(
	fetchImpl: UsageContext["fetch"],
	url: string,
	key: string,
	signal?: AbortSignal,
): Promise<unknown> {
	const response = await fetchImpl(url, {
		headers: { Authorization: `Bearer ${key}` },
		signal: signal ?? AbortSignal.timeout(10_000),
	});
	if (!response.ok) throw new Error(`RouterPlus ${new URL(url).pathname}: HTTP ${response.status}`);
	return response.json();
}

function tokens(row: unknown, name: string): number {
	const value = field(row, name);
	if (typeof value !== "number") throw new Error(`RouterPlus /v1/activity: no ${name}`);
	return value;
}

function spent(rows: unknown[]): number {
	let usd = 0;
	for (const row of rows) {
		// input_tokens includes the cached ones.
		const cached = tokens(row, "cached_input_tokens");
		usd +=
			((tokens(row, "input_tokens") - cached) * RATE.input +
				cached * RATE.cached +
				tokens(row, "output_tokens") * RATE.output) /
			1e6;
	}
	return usd;
}

function limit(id: string, label: string, used: number, max: number, start: number, end: number) {
	const usedFraction = used / max;
	return {
		id: `${PROVIDER}:${id}`,
		label,
		scope: { provider: PROVIDER, windowId: id, shared: true },
		window: { id, label, durationMs: end - start, resetsAt: end },
		amount: {
			unit: "usd",
			used,
			limit: max,
			remaining: Math.max(0, max - used),
			usedFraction,
			remainingFraction: Math.max(0, 1 - usedFraction),
		},
		status: usedFraction >= 1 ? "exhausted" : usedFraction >= 0.8 ? "warning" : "ok",
	};
}

export async function fetchReport(
	config: Config,
	key: string,
	now: number,
	params: UsageParams,
	ctx: UsageContext,
) {
	const { name, planUsd, allowanceUsd, purchasedAt } = config;
	let month = 0;
	while (renewal(purchasedAt, month + 1) <= now) month++;
	const start = renewal(purchasedAt, month);
	const end = renewal(purchasedAt, month + 1);

	const query = new URLSearchParams({
		group_by: "model",
		model: MODEL,
		from: new Date(start).toISOString().slice(0, 10),
		to: new Date(now).toISOString().slice(0, 10),
	});
	const url = `${apiOrigin(params.baseUrl)}/v1/activity?${query}`;
	const rows = field(await getJson(ctx.fetch, url, key, params.signal), "data");
	if (!Array.isArray(rows)) throw new Error("RouterPlus /v1/activity: no data");
	const used = spent(rows);

	// What an upgrade carried over does not renew.
	const allowance = month === 0 ? (allowanceUsd ?? planUsd) : planUsd;
	const limits = [limit("monthly", "Monthly", used, allowance, start, end)];
	const firstDayEnd = purchasedAt + DAY_MS;
	// How the cap treats a carried-over allowance is not documented.
	if (now < firstDayEnd && allowanceUsd === undefined) {
		limits.push(limit("first-24h", "First 24 hours", used, planUsd * FIRST_DAY_SHARE, start, firstDayEnd));
	}
	const email = params.credential?.email;
	return {
		provider: PROVIDER,
		fetchedAt: now,
		limits,
		metadata: { subscriptionPlan: name, ...(email ? { email } : {}) },
	};
}

/** `stored` is the secret saved by /login; the environment wins over it, the Keychain comes last. */
async function managementKey(stored?: string): Promise<string> {
	const key = process.env.ROUTERPLUS_MANAGEMENT_KEY?.trim();
	if (key) return key;
	if (stored?.startsWith("tm_mk_")) return stored;
	if (process.platform !== "darwin") throw new Error("ROUTERPLUS_MANAGEMENT_KEY is not set");
	const { stdout } = await run("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"]);
	return stdout.trim();
}

async function ownsKey(fetchImpl: UsageContext["fetch"], management: string, apiKey: string, signal?: AbortSignal) {
	let cursor: unknown;
	do {
		const next = typeof cursor === "string" ? `&cursor=${encodeURIComponent(cursor)}` : "";
		const page = await getJson(fetchImpl, `${DEFAULT_ORIGIN}/v1/keys?limit=500${next}`, management, signal);
		const rows = field(page, "data");
		if (!Array.isArray(rows)) throw new Error("RouterPlus /v1/keys: no data");
		for (const row of rows) {
			const prefix = field(row, "key_prefix");
			if (typeof prefix === "string" && prefix && apiKey.startsWith(prefix)) return true;
		}
		cursor = field(page, "next_cursor");
	} while (typeof cursor === "string" && cursor);
	return false;
}

export async function login(callbacks: LoginCallbacks): Promise<Credentials> {
	callbacks.onAuth({
		url: CONSOLE_KEYS_URL,
		instructions: "Copy an API key here. Create a management key with only the read scope under Security.",
	});
	const apiKey = (
		await callbacks.onPrompt({ message: "RouterPlus API key", placeholder: "tm_vk_...", secret: true })
	).trim();
	const entered = (
		await callbacks.onPrompt({
			message: "Management key (empty: use ROUTERPLUS_MANAGEMENT_KEY or the Keychain)",
			placeholder: "tm_mk_...",
			allowEmpty: true,
			secret: true,
		})
	).trim();
	if (!apiKey.startsWith("tm_vk_")) throw new Error("The API key must start with tm_vk_");
	const management = entered || (await managementKey());
	if (!management.startsWith("tm_mk_")) throw new Error("The management key must start with tm_mk_");

	const fetchImpl = callbacks.fetch ?? fetch;
	if (!(await ownsKey(fetchImpl, management, apiKey, callbacks.signal))) {
		throw new Error("The API key does not belong to the management key's organization");
	}
	const members = field(
		await getJson(fetchImpl, `${DEFAULT_ORIGIN}/v1/members?limit=200`, management, callbacks.signal),
		"data",
	);
	const owner = Array.isArray(members)
		? members.find(row => field(row, "role") === "owner" && field(row, "status") === "active")
		: undefined;
	// The email identifies the account: a second login replaces the first one.
	const email = field(owner, "email");
	if (typeof email !== "string" || !email) throw new Error("RouterPlus /v1/members: no active owner");

	// RouterPlus keys do not expire. `refresh` holds the management key because it
	// is the second secret that omp passes back to fetchUsage.
	return { access: apiKey, refresh: management, expires: Date.UTC(9999, 0, 1), email };
}

export default function routerplusUsage(pi: ProviderHost) {
	pi.registerProvider(PROVIDER, {
		oauth: { name: "RouterPlus", login },
		usage: {
			id: PROVIDER,
			cacheVersion: 4,
			// /v1/activity checks the management key, not the API key that serves requests.
			validatesCredentials: false,
			async fetchUsage(params, ctx) {
				const now = Date.now();
				const config = parseConfig(JSON.parse(await readFile(CONFIG_PATH, "utf8")), now);
				return fetchReport(config, await managementKey(params.credential?.refreshToken), now, params, ctx);
			},
		},
	});
}
