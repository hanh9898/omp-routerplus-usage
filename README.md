# omp-routerplus-usage

An [omp](https://omp.sh) plugin for the [RouterPlus Pass](https://app.routerplus.com/pass). It makes RouterPlus work like the built-in Claude and Codex accounts:

- **Login:** RouterPlus appears in `/login`, and omp stores the key.
- **Usage:** `omp usage` and `/usage` show the account, the plan and the allowance.
- **Automatic fallback:** omp moves to another model before the allowance runs out, and returns after it renews.

```text
routerplus — 1 account
  you@example.com · plan: Pass Max
    ● Monthly         $0.14 / $1500.00 · 0.0% used · resets in 30d23h
    ● First 24 hours  $0.14 / $300.00  · 0.0% used · resets in 23h36m
```

RouterPlus has no API for the allowance itself. The plugin reads your token totals from `GET /v1/activity` and prices them at the pass rates ($0.30 input, $0.006 cached input, $1.20 output per million tokens). The result is an estimate; the exact figure is in the RouterPlus console under Billing. Not affiliated with RouterPlus.

## Setup

1. Install the plugin:

   ```bash
   omp plugin install github:hanh9898/omp-routerplus-usage
   ```

2. Create two keys in the RouterPlus console, in the same organization:

   - an **API key** (`tm_vk_...`) at [Console → API keys](https://app.routerplus.com/console/keys), for the model requests;
   - a **management key** (`tm_mk_...`) with only the `read` scope at [Console → Security](https://app.routerplus.com/console/security#management-keys), for the usage.

3. Start a new omp session, run `/login`, choose **RouterPlus** and enter both keys. The login asks for your plan and when it started, then writes `~/.omp/agent/routerplus-usage.json`. Check with `omp usage --provider routerplus`.

   `omp login routerplus` works too, but it **shows the keys on the screen** as you type them. `/login` hides them.

The plugin registers the RouterPlus model itself, so no `models.yml` entry is needed. Run `/login` again after you change plan.

### Customizing

The login writes `~/.omp/agent/routerplus-usage.json`:

| Field | Value |
| --- | --- |
| `plan` | `pass` ($125), `plus` ($260) or `max` ($1,500) |
| `purchasedAt` | when the pass started, with a UTC offset; the period renews monthly at this time |
| `allowanceUsd` | optional: the first month's total after an upgrade that carried over unused allowance |

Edit it by hand or run `/login` again. The login suggests a plan from the remaining tokens per minute and defaults the start to the API key's creation time; check the real dates under Billing.

To set the provider yourself, add a `routerplus` block to `~/.omp/agent/models.yml`:

```yaml
providers:
  routerplus:
    baseUrl: https://api.routerplus.com/v1
    api: openai-completions
    auth: oauth # the key comes from /login
    models:
      - id: "deepseek/deepseek-v4.1-flash-1214"
        name: "DeepSeek V4.1 Flash 1214 (RouterPlus)"
        contextWindow: 1000000
        maxTokens: 131072
        reasoning: true
        input: ["text", "image"]
        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}
```

A `routerplus` block in `models.yml` replaces the model the plugin registers. Do not set `apiKey` there: it overrides the login and turns off automatic fallback.

### Management key outside the login

You can leave the management key empty at login. The plugin then reads `ROUTERPLUS_MANAGEMENT_KEY` or, on macOS, this Keychain entry (the command asks for the key):

```bash
security add-generic-password -U -a "$USER" -s routerplus-management-key -w
```

The login saves a copy of that key. If `ROUTERPLUS_MANAGEMENT_KEY` is set, usage always uses it instead of the saved copy.

## Automatic fallback

omp checks the usage before a request and picks the next model in the chain when RouterPlus is nearly used up. This needs three settings in `~/.omp/agent/config.yml`:

```yaml
retry:
  usageAwareFallback: true
  usageReservePct: 3 # leave RouterPlus when 3% is left
  fallbackChains:
    routerplus/deepseek/deepseek-v4.1-flash-1214:
      - anthropic/claude-sonnet-5-6 # any model you can use
```

The decision uses the estimate described below, so keep a reserve above 0.

## Troubleshooting

If the config, the key or the request fails, omp shows no `routerplus` usage, or says `No credentials stored for provider "routerplus"`. The reason is in the log:

```bash
grep -h "usage fetch failed" ~/.omp/logs/*.log | tail -3
```

omp waits about 10 seconds after a failure before it tries again.

If `omp usage` works but omp never falls back, check that the `routerplus` block in `models.yml` has no `apiKey`.

## Limits

- Only one RouterPlus account is supported.
- The login works only with `api.routerplus.com`. For another region, set `apiKey` in `models.yml` and keep the management key in the environment or the Keychain; usage may still work, automatic fallback does not.
- `/v1/activity` counts whole UTC days. The first day of a period includes requests made earlier that day.
- It counts all `deepseek/deepseek-v4.1-flash-1214` requests of the organization, including any paid with prepaid credit.
- RouterPlus serves `/v1/activity` only in some regions. Elsewhere it answers 401 or 404 and the plugin shows no usage.
- Plan sizes and prices are constants in `index.ts`, taken from the RouterPlus docs in December 2026.

## Development

```bash
bun test
omp plugin link .
```

## License

MIT
