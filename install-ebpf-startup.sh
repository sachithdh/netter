#!/bin/sh
set -eu

if [ "$(id -u)" -eq 0 ]; then
    echo "Run this installer as the account that should run Netter." >&2
    exit 1
fi
if [ ! -r /sys/kernel/btf/vmlinux ]; then
    echo "Netter eBPF requires readable kernel BTF." >&2
    exit 1
fi
if ! systemctl --user show-environment >/dev/null; then
    echo "Run this installer from a session with an active systemd user manager." >&2
    exit 1
fi

account_id=$(id -u)

umask 077
source_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
trap 'exit 1' HUP INT TERM
cp -- "$source_dir/Makefile" "$source_dir/monitor.py" "$source_dir"/analytics*.py "$stage/"
cp -R -- "$source_dir/probe" "$source_dir/web" "$stage/"
make -C "$stage"

cat > "$stage/netter.service" <<'UNIT'
[Unit]
Description=Netter network usage dashboard with eBPF accounting

[Service]
ExecStart=/usr/bin/python3 /usr/local/libexec/netter/monitor.py --ebpf
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=default.target
UNIT

if [ -t 0 ] || /usr/bin/sudo -n -v 2>/dev/null; then
    set -- /usr/bin/sudo
else
    set -- /usr/bin/pkexec --disable-internal-agent
fi
"$@" /bin/sh -eu -c '
    stage=$1
    account_id=$2
    destination=/usr/local/libexec/netter

    for directory in /usr/local /usr/local/libexec "$destination" "$destination/web" /etc/sudoers.d; do
        if [ ! -e "$directory" ] && [ ! -L "$directory" ]; then
            /usr/bin/install -d -o root -g root -m 0755 "$directory"
        fi
        if [ -L "$directory" ] || [ ! -d "$directory" ] ||
            [ "$(/usr/bin/stat -c %u -- "$directory")" != 0 ] ||
            [ "$((0$(/usr/bin/stat -c %a -- "$directory") & 022))" -ne 0 ]; then
            echo "Expected a root-owned directory with no group or other write access: $directory" >&2
            exit 1
        fi
    done

    rule=$(/usr/bin/mktemp /etc/sudoers.d/.netter-ebpf.XXXXXX)
    trap '\''/usr/bin/rm -f -- "$rule"'\'' EXIT
    printf "#%s ALL=(root) NOPASSWD: NOSETENV: %s/netpulse-probe ^%s/usage[.]bpf[.]o ([1-9]|[1-5][0-9]|60)\$\n" \
        "$account_id" "$destination" "$destination" > "$rule"
    /usr/bin/chmod 0440 "$rule"
    /usr/sbin/visudo -cf "$rule"

    /usr/bin/install -o root -g root -m 0755 "$stage/build/netpulse-probe" "$destination/"
    /usr/bin/install -o root -g root -m 0644 "$stage/build/usage.bpf.o" "$stage/monitor.py" "$stage"/analytics*.py "$destination/"
    /usr/bin/install -o root -g root -m 0644 "$stage/web/index.html" "$stage/web/style.css" \
        "$stage/web/app.js" "$stage/web/netter.png" "$stage"/web/analytics* "$destination/web/"
    /usr/bin/mv -fT -- "$rule" "/etc/sudoers.d/netter-ebpf-$account_id"
' netter-install "$stage" "$account_id"

unit_dir=${XDG_CONFIG_HOME:-"$HOME/.config"}/systemd/user
mkdir -p -- "$unit_dir"
install -m 0644 "$stage/netter.service" "$unit_dir/netter.service"
systemctl --user daemon-reload
systemctl --user restart netter.service

if ! /usr/bin/python3 - <<'PY'
from http.client import HTTPConnection
import json
import time

deadline = time.monotonic() + 10
while time.monotonic() < deadline:
    connection = HTTPConnection("127.0.0.1", 8727, timeout=1)
    try:
        connection.request("GET", "/api/usage?period=live")
        response = connection.getresponse()
        if response.status == 200:
            data = json.load(response)
            if data["appMethod"] == "ebpf" and data["appActive"]:
                break
    except OSError:
        pass
    finally:
        connection.close()
    time.sleep(0.25)
else:
    raise SystemExit("Netter did not report active eBPF accounting.")
PY
then
    journalctl --user -u netter.service -n 20 --no-pager || :
    systemctl --user stop netter.service
    exit 1
fi

systemctl --user enable netter.service
echo "Netter eBPF is active at http://127.0.0.1:8727 and enabled for your user."
