# Proxy Catalogue Result — WMM-20260926-02 rev3

## Final Linux Docker evidence

- Final implementation and evidence SHA:
  `446cbb269ea30d95280561c26bc086b74f6d9284`.
- Environment: Linux `7.1.9-arch1-2`, Docker `29.7.2`, Docker Compose
  `5.5.0`, Node `v26.8.1`.
- Runtime image: `webmm/user-runtime:wmm-20260926-02r3ui`, digest
  `sha256:afb2318353903c1bf233f1728a6b8a4c832f9e4aad3d4e5913f05eb62e8481cd`.
- Control-plane image digest:
  `sha256:ce404e7d7742abc6926dd88dc459210756ce0aa9fab2a33ba62ec0ba43c36f6e`.
- Command: `WEBMM_RUNTIME_IMAGE=webmm/user-runtime:wmm-20260926-02r3ui
  scripts/control-plane-provisioning-smoke.sh`.
- Result: **SMOKE RESULT: PASS (109 passes)**, **FAIL=0**.

The disposable, local smoke log is deliberately excluded from Git by
`.gitignore`. It was sanitized by the smoke script's fail-closed secret scan:
this committed record contains no credentials, complete proxy URL, session
cookie, token, ticket, endpoint, raw Docker inspect data, or browser argv.

## Relevant verified behaviour

- The authenticated owner proxy DTO contains its credential pair; foreign
  users receive no foreign proxy records.
- Runtime SQLite stores normal `username` and `password` fields and has no
  proxy cipher schema.
- Credentialed start-time proxy checking fails safely without emitting the
  pair; successful public browser starts remain owner-scoped.
- Partial update preserves a pair and the explicit clear action clears it.
- The owner edit form is prefilled from the owner API response, supports
  replacement and explicit clearing, and writes no credential to browser
  storage, query strings, or console output.
