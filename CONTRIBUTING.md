# Contributing

Keep the runtime dependency-free and local-first. Do not vendor third-party code without verified license compatibility and attribution.

## Development

Run python -B tools/build.py, the Node test suite, the Python archive suite and tools/check_release.py --source. Test changed browser behavior against the loopback synthetic fixture. Do not use a real account as a public test fixture.

## Review rules

- A successfully saved response is not the same as a complete conversation or account.
- Never create a success receipt before persisting its referenced bytes.
- Test access-denied, rate-limited, cancellation, repeated/empty cursor pages, storage failure, malformed JSON, unknown blocks and corrupted data.
- All network requests initiated by the script must remain within reviewed authorized GET content routes.
- No upload, mutation, task execution, credential extraction or automatic public deployment.
- Keep original bytes authoritative; derived views must explicitly report omissions.
- Add tests for a new product adapter, preserve unknown schema, and mark actual account acceptance separately.

Use synthetic fixtures in PRs and issues. See SECURITY.md and THIRD_PARTY_NOTICES.md.
