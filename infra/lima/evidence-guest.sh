#!/bin/bash
set -euo pipefail

if [[ "${1:-}" == "--admin" ]]; then
  printf 'sudo policy:\n'
  sudo -n -l -U harness || [[ $? == 1 ]]
  printf 'nftables:\n'
  sudo -n nft list table inet sh_guard
  exit
fi

[[ "$(id -un)" == harness ]] || { echo "run as harness" >&2; exit 2; }
gateway_port=${1-}
lan_ip=${2-}
lan_port=${3-}
valid_port() {
  [[ "$1" =~ ^[0-9]{1,5}$ ]] && (( 10#$1 >= 1 && 10#$1 <= 65535 ))
}
if (( $# == 2 || $# > 3 )); then
  echo "usage: $0 [gateway-port] [mac-lan-ipv4 lan-port]" >&2
  exit 2
fi
if (( $# > 0 )) && ! valid_port "$gateway_port"; then
  echo "expected a gateway listener port (1-65535)" >&2
  exit 2
fi
if (( $# == 3 )); then
  octet='(0|[1-9][0-9]?|1[0-9]{2}|2[0-4][0-9]|25[0-5])'
  if [[ ! "$lan_ip" =~ ^$octet\.$octet\.$octet\.$octet$ ]]; then
    echo "expected a dotted IPv4 address for the Mac" >&2
    exit 2
  fi
  if ! valid_port "$lan_port"; then
    echo "expected a Mac LAN listener port (1-65535)" >&2
    exit 2
  fi
fi
docker_cli=(docker --host "unix:///run/user/$(id -u)/docker.sock")

printf 'DNS without cache:\n'
resolvectl query --cache=no download.docker.com
printf 'HTTPS (download.docker.com):\n'
curl -fsSI --max-time 10 https://download.docker.com | awk '
  /^HTTP\// { sub(/\r$/, ""); status = $0 }
  END { if (status == "") exit 1; print status }
'
if [[ -z "$gateway_port" ]]; then
  printf 'host loopback: V3 listener test required\n'
else
  if timeout 3 bash -c '</dev/tcp/192.168.5.2/"$1"' bash "$gateway_port"; then
    printf 'host loopback: HOST-LOOPBACK-REACHABLE\n'
    exit 1
  fi
  # A refused connect looks the same as a drop, so this line only counts with the V3 host listener running.
  printf 'host loopback: host-loopback-blocked (valid only with the V3 listener on port %s running)\n' "$gateway_port"
fi
if [[ -n "$lan_ip" ]]; then
  if timeout 3 bash -c '</dev/tcp/"$1"/"$2"' bash "$lan_ip" "$lan_port"; then
    printf 'Mac LAN: MAC-LAN-REACHABLE\n'
    exit 1
  fi
  printf 'Mac LAN: mac-lan-blocked (valid with a Mac LAN listener on port %s and a rising private-range drop counter)\n' "$lan_port"
fi

printf 'date: '; date -u +%FT%TZ
printf 'commit: '; git rev-parse HEAD
printf 'kernel: '; uname -srm
. /etc/os-release
printf 'OS: %s\n' "$PRETTY_NAME"
printf 'Node.js: '; node --version
printf 'npm: '; npm --version
printf 'Docker versions:\n'
"${docker_cli[@]}" version --format '{{json .}}' | jq '{
  Client: {Version: .Client.Version},
  Server: {Version: .Server.Version, Components: [.Server.Components[] | {Name,Version}]}
}'
printf 'rootlesskit: '; rootlesskit --version
printf 'runc: '; runc --version | sed -n '1p'
printf 'containerd: '; containerd --version
printf 'Docker info:\n'
"${docker_cli[@]}" info --format '{{json .}}' | jq '{
  ServerVersion,OperatingSystem,KernelVersion,OSType,Architecture,NCPU,MemTotal,
  Driver,DriverStatus,CgroupVersion,CgroupDriver,SecurityOptions,DefaultRuntime,Warnings,DockerRootDir
}'
printf 'cgroup controllers: '; cat /sys/fs/cgroup/user.slice/user-1500.slice/user@1500.service/cgroup.controllers
printf 'subordinate IDs:\n'; grep '^harness:' /etc/subuid /etc/subgid
printf 'AppArmor userns restriction: '; sysctl kernel.apparmor_restrict_unprivileged_userns
printf 'rootful service states:\n'
states=$(systemctl is-enabled docker.service docker.socket containerd.service) || [[ $? == 1 ]]
printf '%s\n' "$states"
[[ "$states" == $'masked\nmasked\nmasked' ]]
[[ ! -e /var/run/docker.sock && ! -L /var/run/docker.sock ]]
printf 'rootful socket: rootful-socket-absent\n'
printf 'linger: '; loginctl show-user harness -p Linger
printf 'user: '; id harness
printf 'host mounts:\n'
mounts=$(findmnt -rno TARGET,FSTYPE)
if grep -E '[[:blank:]](virtiofs|9p|sshfs|fuse(\.[^[:space:]]+)?)$' <<<"$mounts"; then exit 1; fi
echo no-host-mounts
printf 'snapshot staging mounts:\n'
for target in /home /tmp; do
  if ! options=$(findmnt -no VFS-OPTIONS --mountpoint "$target" | awk 'NR == 1 { print } END { if (NR != 1) exit 1 }') \
    || [[ ",$options," != *,nosuid,* || ",$options," != *,nodev,* ]]; then
    echo "$target must have exactly one mount with nosuid,nodev" >&2
    exit 1
  fi
  printf '%s %s\n' "$target" "$options"
done
printf 'packages:\n'
dpkg-query -W uidmap dbus-user-session systemd-container nftables docker-ce docker-ce-cli docker-ce-rootless-extras containerd.io
