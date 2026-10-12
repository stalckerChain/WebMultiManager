# API MultiManager Server

**Status:** not stable / not implemented yet

Server API is not stable/implemented yet. Target prefix `/api/v1`
is taken from [TS.md](../TS.md). Endpoints appear in this file
only simultaneously with code and tests.

Russian [API.md](API.md) is the primary document. Old desktop API
is archived in [legacy API](legacy/desktop/docs/API.en.md)
and is not the supported server contract.

See [TS.md](../TS.md) for target architecture.

## Profile data KV (WMM-20261013-01)

Opaque per-profile key-value store for automation state. The runtime stores
the value byte-for-byte as canonical JSON (parse + `JSON.stringify`) and never
interprets it. The only consumer is the automation-v1 executor: it reads the
value through injection into the task `context.json` (field `profileData`,
parsed JSON or `null` when never written); writes happen only through the
Bearer API below. Only `/api/internal/*`; the control-plane `/api/v1` is not
extended; no GUI; no listing. No localhost guard (a deliberate deviation from
MM: all wmm internal routes rely on the global Bearer auth only).

| Method/path | Success | Errors |
|---|---|---|
| `GET /api/internal/profile-data/:profileId` | 200 `{profile_id, value, updated_at}` | 401 without/with a foreign Bearer; 404 `NOT_FOUND` (no profile); 404 `NO_DATA` (no row) |
| `PUT /api/internal/profile-data/:profileId` `{value}` | 200 `{profile_id, updated_at}` | 401; 404 `NOT_FOUND`; 400 `BAD_REQUEST` (missing `value` key / non-object body); 400 `VALUE_TOO_LARGE` |
| `DELETE /api/internal/profile-data/:profileId` | 204 empty | 401; 404 `NOT_FOUND`; 404 `NO_DATA` |

- `value` may be any JSON type (object/array/string/number/boolean/explicit
  `null`); a missing own `value` key → 400. The limit is 262144 UTF-8 bytes of
  canonical JSON, otherwise `400 VALUE_TOO_LARGE` (byte-precise check).
- The PUT response never contains the value; the PUT log carries only
  `{profileId, size}`.
- Deleting the profile cascades the row (`ON DELETE CASCADE`).
- Automation secrets (wallet/tokens) must never be stored in the value
  (documented ban, TS §10.5/§12). The child Python process never receives a
  Bearer token — reads happen only through the `context.json` injection.
