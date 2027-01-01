# Netter

Netter records Linux network usage and displays it in a local dashboard. It uses a dark layout with live throughput, transfer history, a usage heatmap, per-app totals, and CSV export.

## Start on Kali Linux

```sh
cd /media/axob12/D/UTILS/netpulse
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
- **History** is stored locally in `~/.local/state/netpulse/usage.sqlite3` by default, or under `$XDG_STATE_HOME/netpulse` when set. Netter retains 31 days of minute buckets and tracks five minutes of live samples in memory. Collection starts when you launch the tool. The dashboard shows gaps for periods without measurements.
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

### Update the installed dashboard UI

The eBPF service loads its installed copies of the dashboard files at startup. After editing the UI, run these commands from the Netter checkout to copy the files and restart the service.

```sh
sudo install -o root -g root -m 0644 \
  web/index.html web/style.css web/app.js web/netter.png \
  /usr/local/libexec/netter/web/ &&
systemctl --user restart netter.service
```

Refresh the dashboard at [http://127.0.0.1:8727](http://127.0.0.1:8727) to see the changes.
