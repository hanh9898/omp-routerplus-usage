# omp-routerplus-usage

An [omp](https://omp.sh) plugin that shows your [RouterPlus Pass](https://app.routerplus.com/pass) allowance in `omp usage`.

```text
routerplus — 1 account
    ● Pass Max (monthly)    $0.14 / $1500.00 · 0.0% used · resets in 30d23h
    ● Pass Max (first 24h)  $0.14 / $300.00  · 0.0% used · resets in 23h36m
```

RouterPlus has no API for the allowance itself. The plugin reads your token totals from `GET /v1/activity` and prices them at the pass rates ($0.30 input, $0.006 cached input, $1.20 output per million tokens). The result is an estimate; the exact figure is in the RouterPlus console under Billing. Not affiliated with RouterPlus.

## Setup

You need omp with a provider named `routerplus` in `~/.omp/agent/models.yml`.

1. Install the plugin:

   ```bash
   omp plugin install github:hanh9898/omp-routerplus-usage
   ```

2. Create a **management key** (`tm_mk_...`) with only the `read` scope at [Console → Security](https://app.routerplus.com/console/security#management-keys). A normal API key (`tm_vk_...`) does not work.

3. Store the key. On macOS, in the Keychain (the command asks for the key):

   ```bash
   security add-generic-password -U -a "$USER" -s routerplus-management-key -w
   ```

   On other systems, set `ROUTERPLUS_MANAGEMENT_KEY` in the environment. The variable also takes precedence on macOS.

4. Create `~/.omp/agent/routerplus-usage.json`:

   ```json
   {
     "plan": "max",
     "purchasedAt": "2026-12-28T21:30:00+07:00"
   }
   ```

   | Field | Value |
   | --- | --- |
   | `plan` | `pass` ($125), `plus` ($260) or `max` ($1,500) |
   | `purchasedAt` | when you bought the pass, with a UTC offset; the period renews monthly at this time |
   | `allowanceUsd` | optional: the first month's total after an upgrade that carried over unused allowance |

5. Start a new omp session, or run `omp usage --provider routerplus`.

After you upgrade or change plan, update `plan` and `purchasedAt`.

## Troubleshooting

If the config, the key or the request fails, omp shows no `routerplus` usage, or says `No credentials stored for provider "routerplus"`. The reason is in the log:

```bash
grep -h "usage fetch failed" ~/.omp/logs/*.log | tail -3
```

omp waits about 10 seconds after a failure before it tries again.

## Limits of the estimate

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
