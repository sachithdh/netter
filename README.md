# Netter

Netter records Linux network usage and displays it in a local dashboard. It uses a dark layout with live throughput, transfer history, a usage heatmap, per-app totals, and CSV export.

## Start on Kali Linux

```sh
python3 monitor.py
```

Open [http://127.0.0.1:8727](http://127.0.0.1:8727) in your browser. Leave the terminal running to collect usage and press Ctrl+C to stop.

The default mode needs Python 3 and `ss` from `iproute2`. It uses read-only Linux interface counters and TCP socket diagnostics under your normal account. The dashboard serves its assets over loopback. There are no downloads, telemetry, DNS lookups, or speed tests in the collector. Polling uses a small amount of CPU and disk I/O.

| Setting | Effect |
| --- | --- |
| `--system-only` | Collect interface totals without inspecting TCP sockets. |
| `--interface wlan0` | Use a specific interface. Repeat this option for multiple uplinks when they carry independent traffic. |
| `--proxy-port 1234` | Include app connections to this loopback TCP proxy port if its listener is hidden from your account. Repeat for multiple ports. |
| `--sample-seconds 3` | Change the interface polling interval. Defaults to two seconds. |
| `--port 8730` | Use a different loopback dashboard port. |
| `--state /path/to/usage.sqlite3` | Use a different history file. |

## What the totals measure

- **System usage** comes from interface byte counters. Automatic selection uses the best default route for IPv4 and IPv6, with a fallback to connected physical interfaces. The totals include LAN traffic on those interfaces. On a VPN or layered setup, select the physical uplink explicitly if you want to measure the bytes that leave the machine without counting both layers. [Linux interface statistics](https://docs.kernel.org/networking/statistics.html)
- **Application usage** in default mode samples the TCP sockets visible to your account at least four seconds apart. It groups the observed payload by executable name. UDP traffic, inaccessible processes, and TCP transfers that start and finish between samples can be absent from the per-app view. The system counters still measure traffic on the monitored uplink. [Linux socket diagnostics](https://man7.org/linux/man-pages/man8/ss.8.html)
- **History** is stored locally in `~/.local/state/netpulse/usage.sqlite3` by default, or under `$XDG_STATE_HOME/netpulse` when set. Netter keeps minute buckets for historical analysis, keeps new detailed samples for seven days, and tracks five minutes of live samples in memory. Collection starts when you launch the tool. The dashboard shows gaps for periods without measurements.
- **CSV export** includes timestamped interface bins and per-app totals for the selected period.

## Local proxy detection

Netter automatically detects local TCP listeners owned by recognized proxy processes when their socket ownership is visible. It attributes loopback TCP payload to the app connected to the proxy and leaves ordinary loopback traffic out of the application view. For an unrecognized proxy or a listener whose owner is hidden, pass `--proxy-port` with the proxy's local TCP port.

Observed TCP bytes on the proxy's external sockets appear separately as `proxy_relay` rows in CSV. They can overlap the app-side counts. Earlier records that identify only the proxy remain relay totals. Per-app attribution starts when Netter can see the client socket. It does not recover the app identity from an encrypted tunnel or measure SOCKS UDP relay traffic on the client side.

## Optional eBPF application accounting

For privileged eBPF launches, use an administrator-installed, root-owned `netpulse-probe` helper and `usage.bpf.o` object under `/usr/local/libexec/netter`. Only root should be able to modify those files or their installation directory. A writable checkout can allow another local user to replace the helper before `sudo` runs it.

This mode requires a compatible Linux kernel with BTF and eBPF tracing support and `sudo`. The installer also needs `make`, a C compiler, Clang with a BPF backend, and the libbpf development headers. On Kali the build packages are `build-essential`, `clang`, `libbpf-dev`, and `linux-libc-dev`.

The helper uses verifier-checked tracing programs to observe TCP and UDP socket I/O and update byte counters. It does not capture payload contents or alter socket return values, traffic, network configuration, or kernel files. Its links are unpinned and detach when the helper exits. This mode runs custom programs in the kernel, so use default mode if you want to keep custom code out of the kernel. [eBPF tracing program types](https://docs.ebpf.io/linux/program-type/BPF_PROG_TYPE_TRACING/)

The application view reports socket payload, while system totals come from the network interface. They can differ due to protocol overhead, retransmissions, VPNs and traffic handled by the kernel. The eBPF helper excludes loopback connections where the peer or bind address is available. Netter uses the read-only TCP sampler for the local proxy client connections.

### Install and start eBPF

From a trusted copy of the source, run this in a terminal as the account that should run Netter. Stop any manually running instance first so the service can use the dashboard port and history database.

```sh
sh install-ebpf-startup.sh
```

The installer builds the helper and BPF object, requests administrator approval to install them, and adds a sudo rule for that account. The rule is limited to the installed helper, the installed BPF object, and a sampling interval of 1–60 seconds. The dashboard and history run under your account. The installer checks that eBPF is active at `http://127.0.0.1:8727` before enabling the user service at login.

```sh
systemctl --user status netter.service
journalctl --user -u netter.service -n 30
```

To collect before login and after logout, enable lingering with `loginctl enable-linger "$USER"`.

### Update the installed dashboard and collector

Rerun `sh install-ebpf-startup.sh` from the updated checkout to install the Python modules, dashboard assets and optional helper together. The service opens the existing database and applies the analytics schema on startup.

## Analytics

Run `python3 monitor.py` from the checkout and open [Analytics](http://127.0.0.1:8727/#analytics). All processing and exports stay local. Analytics adds no runtime dependencies. The optional eBPF installation uses the existing build dependencies.

| Tab | Available views |
| --- | --- |
| Overview | Usage and sampled peaks, stacked and cumulative charts, transfer split, period comparisons, selected-range CSV, and insights. |
| Usage Patterns | Weekday-by-hour heatmap, hourly and weekday averages, calendar drill-down, configurable time-of-day groups, and usage statistics. |
| Applications | Payload ranking and distribution, sortable and searchable table, per-app details, and comparison insights. |
| Bandwidth | Throughput and activity, sampled percentiles, zoomable timeline and peak markers, histogram, and optional capacity thresholds. |
| Quota & Forecasting | Overall, daytime and nighttime allowances, add-ons, unlimited windows, billing-cycle forecasts, exhaustion estimates, costs, and warnings. |
| Advanced | Monitored interfaces, retained records, anomaly history, and measurement availability. |

Filters stay selected when changing tabs. Date ranges and quota windows use the browser’s local IANA time zone. App and interface filters select separate traffic scopes because socket payload cannot be assigned reliably to an interface. Quota charts always represent the current billing cycle across monitored uplinks. Charts with interactive plots support keyboard inspection and PNG export.

### Calculations and settings

- Usage sums observed bytes into local hour, day, Monday-start week or calendar-month buckets. The heatmap averages each weekday/hour across observed occurrences, including recorded zero values. Median and population standard deviation use observed daily totals. Partial days count toward these descriptive statistics. Calendar comparisons for incomplete periods use the same elapsed duration wherever both calendar windows allow it. New traffic is written in minute buckets and flushed periodically, so a partial boundary minute has minute-level precision.
- Rates divide measured bytes by the elapsed interval and convert bytes to bits. Median, 95th percentile and histogram use time weighting. A gap breaks activity sessions. Capacity and activity thresholds are configurable in Bandwidth. With both directions selected, capacity utilisation uses the higher configured directional utilisation per sample. Older speeds in the timeline are measured bucket averages and stored sample peaks.
- Quota amounts use decimal GB. A billing day that falls after the end of a month is clamped to that month’s last date. Use comma-separated local windows such as `06:00–00:00` and `00:00–06:00` for split packages. Unlimited windows take precedence. The overall tier includes all metered traffic and can overlap the daytime and nighttime tiers. Estimated costs are per tier. Coverage is shown when history is incomplete.
- Forecasts allow a cycle average when at least one day has elapsed and at least 80% of eligible elapsed cycle time was measured, a seven-day average with seven qualifying prior days, or weekday averages with at least two qualifying prior observations per weekday in the last eight weeks. Qualifying days have at least 80% measured eligible time. Netter shows the available method it uses and leaves estimates empty when coverage is insufficient. Forecasts extend observed consumption through the remaining cycle and estimate overage cost from projected excess GB.
- Anomalies use the median and scaled median absolute deviation of at least seven comparable earlier observations. A meaningful fixed minimum and a relative threshold must also be exceeded. Gaps and partial observations can disqualify a baseline. Warnings describe unusual consumption or throughput.

### Storage and API

Migration is automatic and additive. The existing `traffic` and `applications` tables and data remain usable. Existing minute history stays in place, and the previous 31-day cleanup for those tables stops on upgrade. History already expired by older versions cannot be restored. SQLite uses WAL mode so analytics readers can query committed history alongside the collector.

| Added table or index | Data |
| --- | --- |
| `analytics_samples`, `analytics_samples_time` | Seven days of elapsed-time samples for monitored interfaces, system totals, and app observations. |
| `analytics_interfaces`, `analytics_interfaces_time` | Per-interface minute totals, observed seconds and sample peaks from upgrade onward. |
| `analytics_app_coverage`, `analytics_app_name` | Observed app-sampler time by minute and an index for app history lookups. |
| `analytics_settings` | Quotas, periods, forecasting preferences, capacity and activity thresholds in the local database. |

- `GET /api/analytics` returns JSON for the requested `tab`. Optional filters are `preset`, `start`, `end`, `interval`, `interface`, `application`, `direction`, `timezone` and `comparison`. Dates are local `YYYY-MM-DD` or Unix seconds, with an exclusive end. Custom ranges are capped at 370 days.
- `GET /api/analytics/export` accepts the same filters and returns the selected usage buckets and available application totals as CSV.
- `GET /api/analytics/settings` returns settings. `PUT /api/analytics/settings` accepts a JSON object containing changed settings. Invalid analytics input returns a JSON error with HTTP 400.
- The original `GET /api/usage` continues to serve the live dashboard. Historical reports load on demand and use a short server cache.

### Measurement limits and possible improvements

Interface history, exact sample percentiles, application sample rates and activity cannot be backfilled from the original tables. Sample-only activity and longest-transfer records are limited to the retained seven days. Application rates in eBPF mode use primary probe frames. Supplementary local proxy TCP totals have a separate cadence and are included in payload history where available. App identity is the recorded executable, without process or foreground/background history. Automatic interface selection prefers a detected physical default route. For VPNs or layered virtual setups, configure the independent uplinks explicitly to choose the layer being measured.

The current collectors provide no historical per-protocol totals, destination attribution or connectivity measurements. Interface idle time describes observed transfer activity. Future extensions could add opt-in payload-free protocol counters, privacy-controlled destination summaries, explicit connectivity probes, and compact longer-term sample rollups.

Run the analytics tests with `python3 -m unittest discover -s tests -v`. Use `make -B` to verify the optional eBPF build.
