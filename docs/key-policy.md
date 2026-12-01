# API key policies

Edit a key's **Policy** on the dashboard Endpoint page. Policies are stored in
the key's SQLite `policy` JSON column; the dashboard and management APIs use the
same normalization.

```json
{
  "providerAccess": "allowlist",
  "budgets": [
    { "provider": "*", "period": "week", "limitUsd": 40 },
    { "provider": "codex", "period": "day", "limitUsd": 0 }
  ],
  "blockedProviders": ["xai"],
  "blockedCombos": ["gpt-pro-*"],
  "maxConcurrent": 4,
  "breaker": { "mode": "period", "durationMinutes": 5 }
}
```

## Provider access and budgets

- **`unlimited`** is the default when `providerAccess` is absent, preserving
  legacy behavior: unbudgeted providers are allowed, positive budgets cap spend,
  and nonpositive budgets do not restrict access or spend.
- **`allowlist`** requires a positive budget for the resolved provider or `*`.
  A missing or zero matching budget denies access with 403, even for free or
  unpriced models. `{ "providerAccess": "allowlist" }` is a saveable deny-all policy.
- A provider-specific zero budget denies that provider even if `*` is positive.
  A zero `*` budget denies all providers, including those with positive entries.
  All applicable positive budgets still constrain spend.
- Zero amounts are retained on save; negative amounts normalize to zero. Blank
  dashboard budget amounts must be filled in or the row removed.
- Budget periods are UTC: day at 00:00, ISO week on Monday at 00:00, month on
  the 1st at 00:00. Existing concurrency (429) and budget breaker recovery apply;
  resetting a breaker does not remove an access denial.

## Provider blocks

`blockedProviders` explicitly denies a resolved provider in **both** access modes.
Matching is case-insensitive and `*` matches zero or more characters; all other
characters are literal. Use canonical provider IDs such as `xai`,
`codex-backup`, or patterns such as `*-backup`. A blocked provider returns 403
with `code: "provider_blocked"` before any credential lookup or upstream
request. Combo members and the System One classifier are checked the same way.

Use provider blocks, not tiny positive budgets, to express "this key may not use
this provider": a positive budget is only a spend cap, so it permits access
until spend accrues and never blocks free or zero-priced traffic. Provider
blocks are independent of budgets and combo blocks. An empty list blocks
nothing; `blockedProviders: []` clears the field.

## Combo blocks

`blockedCombos` contains combo names/patterns. Matching is case-insensitive;
`*` matches zero or more characters. Enter one pattern per line in the dashboard.
An empty list blocks no combos. A matching combo, including one reached through
an alias, is denied with 403 (`combo_blocked`) before its members execute.
Nested combos and combo aliases are preflighted before any outer combo member
executes, including parallel fusion panels. Combo blocks and provider access
checks are independent.

## Save and bulk-update contract

- `POST /api/keys` accepts `{ "name": "example", "policy": { ... } }` and
  returns the saved normalized policy when supplied.
- `GET /api/keys` and `GET /api/keys/:id` return the persisted policy.
- `PUT /api/keys/:id` with `{ "policy": { ... } }` replaces the policy. Omitting
  `policy` preserves it; `policy: null` clears it. The single editor sends all
  its policy fields, including access mode, provider blocks, combo blocks and
  zero budgets.
- `POST /api/keys/bulk/policy` accepts `{ "ids": ["..."], "policy": { ... },
  "merge": true }`. It merges supplied top-level fields with **each current
  saved policy before normalization**. Arrays replace their entire field;
  `budgets: []`, `blockedProviders: []`, `blockedCombos: []` and
  `maxConcurrent: null` explicitly clear those settings. Omitted fields are
  preserved.
- The bulk editor updates only checked fields. Changing concurrency or budgets
  alone therefore preserves each key's access mode and combo blocks. Clearing
  budgets while retaining `allowlist` deliberately denies all providers.
- Without `merge: true`, the bulk API retains full-replacement semantics;
  `policy: null` clears the policy. The dashboard's explicit clear action also
  clears all policy restrictions. Results are reported per key.
