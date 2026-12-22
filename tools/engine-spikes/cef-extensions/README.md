# Extensions in off-screen CEF browsers (phase 1 probe)

Tests what Chromium's extension system does in the kind of browser Dhyana uses:
windowless, Alloy style. Not part of the Dhyana build.

- `probe.cc`: opens windowless views in the global, a second on-disk and a private context.
- `ext-mv3`, `ext-mv2`: self-written test extensions. They report by POST.
- `server.py`: local test origin on 127.0.0.1:8787.
- `run.sh`: runs one case and prints the reports.
- `results/`: logs of the runs quoted in the report.

Build:

```bash
cmake -S . -B "$BUILD" -G Ninja -DCEF_ROOT="$CEF" && ninja -C "$BUILD" ext_probe
```
