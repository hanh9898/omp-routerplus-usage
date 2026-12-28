// Shows the RouterPlus Pass allowance in `omp usage` and `/usage`.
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
}

interface UsageContext {
	fetch(url: string, init?: RequestInit): Promise<Response>;
}

interface ProviderHost {
	registerProvider(
		name: string,
		config: {
			usage: {
				id: string;
				cacheVersion: number;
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
		scope: { provider: PROVIDER },
		window: { id, label, durationMs: end - start, resetsAt: end },
		amount: {
			unit: "usd",
			used,
			limit: max,
			remaining: Math.max(0, max - used),
			usedFraction,
			remainingFraction: Math.max(0, 1 - usedFraction),
		},
		// Computed, not reported by RouterPlus: never claim "exhausted".
		status: usedFraction >= 0.8 ? "warning" : "ok",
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
	const response = await ctx.fetch(`${apiOrigin(params.baseUrl)}/v1/activity?${query}`, {
		headers: { Authorization: `Bearer ${key}` },
		signal: params.signal ?? AbortSignal.timeout(10_000),
	});
	if (!response.ok) throw new Error(`RouterPlus /v1/activity: HTTP ${response.status}`);
	const rows = field(await response.json(), "data");
	if (!Array.isArray(rows)) throw new Error("RouterPlus /v1/activity: no data");
	const used = spent(rows);

	// What an upgrade carried over does not renew.
	const allowance = month === 0 ? (allowanceUsd ?? planUsd) : planUsd;
	const limits = [limit("monthly", `${name} (monthly)`, used, allowance, start, end)];
	const firstDayEnd = purchasedAt + DAY_MS;
	// How the cap treats a carried-over allowance is not documented.
	if (now < firstDayEnd && allowanceUsd === undefined) {
		limits.push(limit("first-24h", `${name} (first 24h)`, used, planUsd * FIRST_DAY_SHARE, start, firstDayEnd));
	}
	return { provider: PROVIDER, fetchedAt: now, limits };
}

async function managementKey(): Promise<string> {
	const key = process.env.ROUTERPLUS_MANAGEMENT_KEY?.trim();
	if (key) return key;
	if (process.platform !== "darwin") throw new Error("ROUTERPLUS_MANAGEMENT_KEY is not set");
	const { stdout } = await run("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"]);
	return stdout.trim();
}

export default function routerplusUsage(pi: ProviderHost) {
	pi.registerProvider(PROVIDER, {
		usage: {
			id: PROVIDER,
			cacheVersion: 3,
			async fetchUsage(params, ctx) {
				const now = Date.now();
				const config = parseConfig(JSON.parse(await readFile(CONFIG_PATH, "utf8")), now);
				return fetchReport(config, await managementKey(), now, params, ctx);
			},
		},
	});
}
