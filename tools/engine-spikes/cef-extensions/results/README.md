Logs of the 2026-12-22 runs on terra (patched CEF 158.0.7, headless). `server.log` has the extension and page reports, `probe.log` what CEF saw, `procs.log` the processes.

- `mv2-*` and `bench-*` ran with a copy of libcef.so changed by `patch-mv2.py`.
- `mv3` holds the last run on that profile (its page result is the private view, where the extension is off); the extension's storage counter reads 2 there, after two earlier runs.
- `race-s*` use static rules, `race-d*` dynamic rules.
- `scripts/`: the exact commands for each batch. They ran in `/tmp/cef-ext` on terra (`src/` = this folder, `cef/` = the CEF distribution).
- `store` and `store-blocked` used the real network: the Web Store page without and with a blocklist policy. Nothing was installed.
