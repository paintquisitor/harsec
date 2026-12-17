#!/bin/bash
set -euo pipefail

template="$(dirname "$0")/security-harness.yaml"
config="${LIMA_HOME:-$HOME/.lima}/_config"

printf 'date: '; date -u
printf 'macOS:\n'; sw_vers
printf 'Lima: '; limactl --version
printf 'instance:\n'
limactl list --json security-harness | jq -e '{
  name,status,vmType,arch,cpus,memory,disk,sshLocalPort,
  config:{mounts:.config.mounts,plain:.config.plain,portForwards:.config.portForwards}
}'
printf 'template sha256: '; shasum -a 256 "$template"
printf 'global config:\n'; ls -l "$config/"
for name in default.yaml override.yaml; do
  if [[ -e "$config/$name" || -L "$config/$name" ]]; then
    printf '%s: present\n' "$name"
    exit 1
  fi
  printf '%s: absent\n' "$name"
done
printf 'SSH key files:\n'; ls -l "$config"/user*
printf 'Lima listeners:\n'
tcp_listeners=$(lsof -nP -a -c limactl -iTCP -sTCP:LISTEN) || [[ $? == 1 ]]
udp_sockets=$(lsof -nP -a -c limactl -iUDP) || [[ $? == 1 ]]
printf '%s\n' "$tcp_listeners" "$udp_sockets" | awk '
  !NF || /->/ { next }
  $1 == "COMMAND" { if (!header++) print; next }
  $9 !~ /^127[.]0[.]0[.]1:[0-9]+$/ { bad = 1; next }
  { print }
  END {
    if (bad) {
      print "Lima listener bound to an address other than 127.0.0.1" > "/dev/stderr"
      exit 1
    }
  }
'
