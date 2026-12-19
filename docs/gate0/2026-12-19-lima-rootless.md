# Gate 0 — rootless Docker w Lima, 2026-12-19

**Gate 0 pozostaje otwarty.** Weryfikacja techniczna §16.3 w VM zakończyła się pomyślnie. Decyzja właściciela O1 w sprawie braku AppArmor na kontener (§16.2), ADR-002 oraz potwierdzenie punktu 3 Gate 0 pozostają otwarte.

## Środowisko i odtworzenie VM

- Commit poddany testom: `1d928e3519368040ec0c41a9fdf1ef2ffc3bb5fe` (`1d928e3`, merge PR #7 na `main`).
- Przebudowa rozpoczęła się 2026-12-19 o 10:31:17 UTC. Skrypty dowodowe hosta i gościa wykonały się odpowiednio o 10:32:38 i 10:37:25 UTC. Ponowny rozruch i sonda zakończyły się tego samego dnia.
- SHA-256 `infra/lima/security-harness.yaml`: `086d1d11fd040eb67517fb3190930333b874cb85aa8398744ad639b28705bf3b`. SHA-256 obrazu Ubuntu odczytanego z cache: `ea34206e23c020547e9545654f3ac9369bfd6e02b5d29e0686b143a14cbe73a7`, zgodny z przypięciem.
- M6: instancję `security-harness` usunięto i utworzono od nowa z szablonu z `main`. Lima zakończyła wszystkie próby gotowości. VM działa z `vz`, architekturą `aarch64`, 4 CPU, 4 GiB RAM i dyskiem 15 GiB. Ma `plain: true`, wyłączone montowania hosta i wyłącznie przekierowanie SSH.
- M7: `evidence-host.sh` zakończył się kodem `0`. W `~/.lima/_config/` nie było `default.yaml` ani `override.yaml`. Tryby `networks.yaml`, `user` i `user.pub` to odpowiednio `0600`, `0600` i `0644`. Zarejestrowano jedynie metadane kluczy.
- V1: znacznik `provision-v1-node24.24.0-docker29.10.2-containerd2.4.3.done` istniał. Cloud-init: `status: done`, `extended_status: degraded done`, `errors: []`. Jedyne `recoverable_errors` to ostrzeżenia `DEPRECATED` o kluczach generowanych przez Limę (`ssh-authorized-keys`, `uid` jako tekst). Lima potwierdziła krok gotowości „Security-harness provisioning finished”. W logu były dwa wpisy informacyjne Dockera o próbie usunięcia nieistniejących tabel `docker-bridges` (IPv4 oraz IPv6). Docker zakończył inicjalizację i udostępnił API. Brak błędu skryptu provisioningu lub niezgodności odcisku klucza.

| Składnik | Wersja |
| --- | --- |
| Lima | 2.3.1 |
| macOS | 26.6 (25G72) |
| System gościa | Ubuntu 24.04.5 LTS |
| Jądro gościa | Linux 6.8.0-155-generic aarch64 |
| Node.js / npm | v24.24.0 / 11.21.3 |
| Docker CLI / Engine | 29.10.2 / 29.10.2 |
| rootlesskit | 3.4.0+dev |
| runc | 1.5.3 |
| containerd | v2.4.3 (`4c315d1b6e22360ebab31214e9e4302f503988df`) |
| docker-init | 0.19.0 |

Wersje pakietów odczytane w gościu.

| Pakiet | Wersja |
| --- | --- |
| `docker-ce`, `docker-ce-cli`, `docker-ce-rootless-extras` | `5:29.10.2-1~ubuntu.24.04~noble` |
| `containerd.io` | `2.4.3-1~ubuntu.24.04~noble` |
| `dbus-user-session` | `1.14.10-4ubuntu4.2` |
| `nftables` | `1.0.9-1ubuntu0.2` |
| `systemd-container` | `255.4-1ubuntu8.19` |
| `uidmap` | `1:4.13+dfsg1-4ubuntu3.4` |

### Inwarianty gościa i daemon (V2, V4)

- Rootful `docker.service`, `docker.socket` i `containerd.service` miały stan `masked`. Brak `/var/run/docker.sock`. Użytkownik `harness` ma UID i GID 1500, wyłącznie grupę `harness`, `Linger=yes` i odmowę `sudo -l -U harness`.
- `/etc/subuid` i `/etc/subgid` zawierają po jednym `harness:655360:65536` bez nakładania zakresów. Katalog `/home/harness` miał tryb `0750` i właściciela `harness`. Tryb i właściciel `/run/user/1500` to `0700` i UID 1500.
- `kernel.apparmor_restrict_unprivileged_userns=1`. Kontrolery cgroup użytkownika: `cpuset cpu io memory pids`. Nie wykryto montowań hosta. Polecenie `findmnt -no VFS-OPTIONS --mountpoint` zwróciło dla `/home` i `/tmp` po jednym wierszu `rw,nosuid,nodev,relatime`.

Sygnatura V4 była dokładnie zgodna z oczekiwaniem.

```text
["name=seccomp,profile=builtin","name=rootless","name=cgroupns"] systemd overlayfs [["driver-type","io.containerd.snapshotter.v1"]] null
```

Wybrane pola `docker info`.

```json
{
  "ServerVersion": "29.10.2",
  "OperatingSystem": "Ubuntu 24.04.5 LTS",
  "KernelVersion": "6.8.0-155-generic",
  "OSType": "linux",
  "Architecture": "aarch64",
  "NCPU": 4,
  "MemTotal": 4093812736,
  "Driver": "overlayfs",
  "DriverStatus": [
    [
      "driver-type",
      "io.containerd.snapshotter.v1"
    ]
  ],
  "CgroupVersion": "2",
  "CgroupDriver": "systemd",
  "SecurityOptions": [
    "name=seccomp,profile=builtin",
    "name=rootless",
    "name=cgroupns"
  ],
  "DefaultRuntime": "runc",
  "Warnings": null,
  "DockerRootDir": "/home/harness/.local/share/docker"
}
```

## Zestawy testowe (V5–V7)

Checkout w gościu był odłączony na `1d928e3`, z pustym wynikiem `git status --porcelain`. `npm ci`, `npm run check` i `npm run build` zakończyły się kodem `0`. Dla `npm run check | tee` oba kody z `PIPESTATUS` wyniosły `0`. `docker image inspect` zwrócił architekturę `arm64` oraz oczekiwany `Id` i `RepoDigests` dla `alpine@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc`.

| Uruchomienie Vitest | Łącznie | Zaliczone | Niepowodzenia | Pominięte (`pending`) |
| --- | ---: | ---: | ---: | ---: |
| `npm run check` w VM (ustawienia domyślne) | 1087 | 1066 | 0 | 21 |
| `sandbox.integration.test.ts` (`rootless-linux`) | 18 | 18 | 0 | 0 |
| `sandbox.qa.test.ts` (`rootless-linux`) | 25 | 25 | 0 | 0 |
| `scheduler.qa.test.ts` (`rootless-linux`) | 35 | 35 | 0 | 0 |
| Sonda po restarcie (filtr `-t`) | 18 | 1 | 0 | 17 |

Liczba 18 odpowiada 10 wywołaniom `it` i 8 przypadkom parametryzowanym przez `it.each`. Liczby zestawów Docker pochodzą z reporterów JSON. Po zestawach Docker liczba kontenerów z etykietą `io.security-harness.instance` wyniosła `0`.

### Pełny raport preflight

Przebieg z `SH_SANDBOX_REPORT=1` zwrócił 49 pozytywnych kontroli.

```json
{
  "backend": "rootless-linux",
  "mac": "none",
  "checks": {
    "daemon_os": true,
    "daemon_backend": true,
    "daemon_security_options": true,
    "daemon_cgroup": true,
    "daemon_storage": true,
    "daemon_warnings": true,
    "daemon_runtime": true,
    "daemon_seccomp": true,
    "image_present": true,
    "image": true,
    "user": true,
    "env": true,
    "labels": true,
    "command": true,
    "tty": true,
    "volumes": true,
    "privileged": true,
    "caps": true,
    "security_opt": true,
    "apparmor_profile": true,
    "rootfs_ro": true,
    "network": true,
    "namespaces": true,
    "mounts": true,
    "tmpfs": true,
    "devices": true,
    "resources": true,
    "runtime": true,
    "masked_paths": true,
    "probe_exit": true,
    "probe_parsed": true,
    "uid": true,
    "userns": true,
    "probe_mac": true,
    "capabilities": true,
    "no_new_privs": true,
    "seccomp": true,
    "pid_namespace": true,
    "probe_env": true,
    "host_paths": true,
    "probe_rootfs_ro": true,
    "snapshot_ro": true,
    "probe_tmpfs": true,
    "shm": true,
    "mount_set": true,
    "probe_network": true,
    "cgroup": true,
    "rlimits": true,
    "removed": true
  },
  "isolation": "verified"
}
```

### Dwa przypadki OOM

| Przypadek | `ExitCode` | `OOMKilled` | Powód |
| --- | ---: | --- | --- |
| Bezpośrednie zadanie Sandbox Managera | 137 | `false` | `nonzero_exit` |
| Zadanie schedulera | 137 | `true` | `resource_limit` |

Każdy powód wystąpił w jednym przypadku. W obu testach zadanie miało status `failed`. Wartości `ExitCode` i `OOMKilled` zapisano w `oom-inspects-g0.jsonl`. Klasyfikacja pochodzi z kodu managera i schedulera z testowanego commita. Dziennik jądra z rozruchu testowego zawiera dwa wpisy `oom-kill:constraint=CONSTRAINT_MEMCG` (10:35:03 i 10:35:06 UTC), po jednym na przypadek, co potwierdza, że w przypadku z `OOMKilled: false` zaginęło powiadomienie, a nie zabicie przez jądro. Wypis zapisano w `kernel-oom-g0.txt`.

## Sieć i skrypty dowodowe (V3, V9)

- Agent Lima nasłuchiwał wyłącznie na `127.0.0.1`: SSH `63467/tcp`, hostResolver `63468/tcp` i `50451/udp`. Odczyt `lsof -nP -a -c limactl -i` potwierdzono dla PID agenta tej instancji. Przekierowanie SSH łączy hosta z gościem. Sonda z gościa do bramy `192.168.5.2:22` zakończyła się kodem `124`.
- `resolvectl query --cache=no download.docker.com` otrzymało z sieci rekordy A i AAAA przez `eth0` (51,2 ms). `curl` do `https://download.docker.com` zwrócił `HTTP/2 200`.
- Podczas sond działały dwa procesy `nc` na Macu, nasłuchujące na `127.0.0.1:18080` oraz `0.0.0.0:18081`. Gość nie połączył się z `192.168.5.2:18080` ani z `<mac-lan-ip>:18081`. Próba IPv6 `ping -6` do `ff02::1%eth0` wysłała jeden pakiet, otrzymała zero odpowiedzi i zakończyła się kodem `1`. Po pomiarze zatrzymano oba procesy nasłuchujące i usunięto tymczasową regułę licznika.
- `evidence-guest.sh` jako `harness` zakończył się kodem `0`, z sekcjami commita i obu montowań. Raporty `--admin` przed i po potwierdziły odmowę sudo oraz przyrosty liczników `inet sh_guard`.

| Reguła wyjściowa nftables | Pakiety przed → po | Bajty przed → po |
| --- | ---: | ---: |
| Licznik sondy TCP do bramy na port 18080 | 0 → 3 | 0 → 180 |
| Blokada bramy | 6 → 12 | 1056 → 1416 |
| Blokada zakresów prywatnych, CGNAT, link-local i multicast | 0 → 3 | 0 → 180 |
| Blokada IPv6 | 3 → 4 | 168 → 272 |

Łańcuch `output` akceptował ruch na `lo`, odpowiedzi na połączenia SSH oraz DNS (TCP i UDP 53) i DHCP (UDP 67) do bramy. Odrzucał pozostały ruch do bramy, adresy w `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `169.254.0.0/16`, `224.0.0.0/4` oraz wychodzący ruch IPv6.

## Kontrole negatywne i ponowny rozruch

- V8, profil Desktop w VM. Polecenie `SH_SANDBOX_BACKEND=docker-desktop-dev npm run test:sandbox` zakończyło się kodem `1`. Preflight w `beforeAll` zwrócił `isolation: unavailable`, a `daemon_backend`, `daemon_security_options` i `daemon_cgroup` miały wartość `false`.
- V8, zatrzymany Docker. Przy `XDG_RUNTIME_DIR=/run/user/1500` usługa `docker` miała stan `inactive`. Jedna próba preflight zwróciła `{"backend":"unavailable","mac":"none","checks":{},"isolation":"unavailable"}`. Po `systemctl --user start docker` polecenie `docker info` zakończyło się kodem `0`. Skrypt pomocniczy nie usunął swojego katalogu tymczasowego (`EACCES`). Katalog usunął użytkownik administracyjny gościa. Nie wpływa to na wynik preflight.
- V11, restart 2026-12-19 o 10:37 UTC. Czas modyfikacji `boot-hardening.ok` zmienił się z `10:32:19.452446659 UTC` na `10:37:54.600000003 UTC`. `lsmod` wykazał `nf_tables`. `journalctl --list-boots` pokazał dwa uruchomienia, `-1` i `0`. V2 i dokładna sygnatura V4 ponownie spełniły kryteria.
- V11, sonda V3. Zapytanie DNS bez cache zwróciło rekordy z sieci w 30,3 ms. Obie próby TCP do bramy (22 i 18080) zakończyły się kodem `124`. Licznik sondy na 18080 wzrósł z 0 do 3. Agent Lima ponownie nasłuchiwał wyłącznie na `127.0.0.1`, na portach `63618/tcp` (SSH), `63619/tcp` i `64726/udp` (hostResolver). Sondy do LAN Maca i HTTPS nie powtarzano po restarcie.
- V11, `verifies the live probe`. Test zakończył się kodem `0`. Raport powtórzył `backend: rootless-linux`, `mac: none`, `isolation: verified` i 49 kontroli `true`. Filtr celowo pominął pozostałe 17 przypadków. VM pozostała uruchomiona.

## Poprawki projektu i ograniczenia

Poprawki z §7 (2026-12-17) i §7.1 (2026-12-18) zastosowano zgodnie z testowanym commitem.

| Poprawka | Znaczenie |
| --- | --- |
| D-A1 | `nf_tables` jest ładowany przed konfiguracją rootless, a `/etc/modules-load.d/security-harness.conf` utrwala tę konfigurację po restarcie. |
| D-A2 | SSH z forwardera Lima i DNS gościa korzystają z bramy `192.168.5.2`. Reguły przepuszczają odpowiedzi SSH, DNS i DHCP przed blokadami wyjściowymi. |
| D-A3 | Weryfikacja klucza repozytorium Docker wymaga dokładnie jednego rekordu `pub` z przypiętym odciskiem klucza głównego. |
| D-A4 | `verifyIdMap` odrzuca każdy zakres obejmujący ID hosta poza `[0, hostId, 1]`. |
| D-A5 | Rootless runc montuje sześć domyślnych urządzeń OCI z `devtmpfs` gościa (`full`, `null`, `random`, `tty`, `urandom`, `zero`). Profil rootless wymaga dla każdego `devtmpfs`, korzenia `/<nazwa>` i `nosuid`. Profil Desktop ma pustą listę tych montowań. |
| D-A6 | Montowania `/home` i `/tmp` na samych sobie nadają flagi `nosuid,nodev`, które bind mount `/snapshot` dziedziczy w rootless userns. Osobna kontrola `snapshot_ro` dalej wymaga montowania tylko do odczytu. |
| D-A7 | Sonda wymaga `tmpfs` z korzeniem `/` i `nosuid` dla `/dev` oraz `nosuid` dla masek `/null`. Boot sprawdza flagi po restarcie nftables, wymagając jednego wiersza `VFS-OPTIONS` na punkt montowania. Wpis `fstab` powoduje błąd w razie konfliktu. Zmiana szablonu wymaga ponownego utworzenia VM. |
| V3 | Kryterium obejmuje wyłącznie lokalne listenery SSH i hostResolver, dodatnią kontrolę DNS, osobny licznik sondy bramy oraz odrzuconą próbę do LAN Maca. |
| M7 | Wymagany tryb prywatnego `user` to `0600`. Akceptowany tryb publicznego `user.pub` to `0644`. |

- **C4.** `hostLoopback: false` usuwa mapowanie bramy na loopback Maca. gvproxy nadal wykonuje NAT przez sockety hosta. Przed D-A2 obejmowało to usługi Maca nasłuchujące na wszystkich adresach, LAN i trasy VPN. Z D-A2 ruch wychodzący gościa może trafić do publicznego internetu lub do bramy w ramach DNS i DHCP.
- **C5.** hostResolver Lima oferuje DNS przez TCP i UDP na `127.0.0.1` Maca. Korzystać z niego mogą lokalne procesy i kontenery Docker Desktop przez `host.docker.internal`. Gość korzysta z DNS gvproxy (`*_DNS_LOCAL_PORT=0`). To przyjęty wyjątek.
- **C9.** Przed D-A3 plik zawierający drugi dołączony klucz mógł przejść sprawdzenie odcisku.
- **C10.** `nf_tables` jest dostępne dla `CAP_NET_ADMIN` wewnątrz userns rootlesskit. Po ucieczce do `harness` błąd jądra może umożliwić eskalację do roota gościa. CVE jądra są przesłanką do ponownego provisioningu (O6).
- **C11.** Rootless Docker lub containerd może zgubić powiadomienie OOM mimo działania mechanizmu memcg. Systemd może usunąć przejściową cgroup przed odczytem `memory.events` przez shim containerd. Kod `137` sam nie potwierdza OOM. Po utracie powiadomienia fail-closed obowiązuje tylko wtedy, gdy jądro zabije proces główny. Jeżeli zabije wyłącznie proces potomny i proces główny zwróci `0`, częściowy skan może zostać oznaczony jako `completed`. Przed rejestracją dowolnego skanera wieloprocesowego wymagany jest zaufany shim entrypoint z przypiętego obrazu, który po zakończeniu narzędzia odczyta `oom_kill` z `/sys/fs/cgroup/memory.events` w prywatnym cgroupns i zwróci niezerowy kod, jeżeli licznik jest dodatni. C11 zaakceptował właściciel 2026-12-18. Testy dopuszczają `{memory_limit, nonzero_exit}` (scheduler: `{resource_limit, invalid_result}`) wyłącznie dla `rootless-linux`.
- **C12.** Urządzenia rootless współdzielą i-węzły `devtmpfs` z gościem i innymi sandboxami. Zadanie o UID 65534 może zaobserwować dostęp przez `inotify` lub zmienić znaczniki czasu, co tworzy kanał boczny między sandboxami. Ryzyko resztkowe jest niskie dla statycznych, zaufanych skanerów. Wymaga ponownej oceny przed `dynamic-local` lub równoległymi uruchomieniami wielu dzierżawców.

## Otwarte decyzje i zadania

- **O1 — decyzja właściciela oczekuje.** Rootless Docker nie zapewnia AppArmor na kontener, co pozostawia niespełniony wymóg MAC z §16.2.
- **ADR-002 pozostaje otwarty.** Obejmuje oficjalne interfejsy dostawców, dostęp CVP, koszt i politykę eksportu danych. Broker działa na atrapach.
- ADR-003 (retencja i usuwanie dowodów) wymaga decyzji przed użyciem realnych danych. Punkt 3 Gate 0 czeka na potwierdzenie właściciela.
- O3: brak listy dozwolonego ruchu wychodzącego VM po provisioningu.
- Zaufany shim odczytujący `oom_kill` jest warunkiem dopuszczenia skanerów wieloprocesowych (C11).
- N3 wymaga przypięcia zakresu `subuid` w profilu backendu. Otwarte pozostają ustawienie `noexec` na `/dev/shm` kontenera oraz wybór listenerów przez PID instancji w `evidence-host.sh`.
- F4 wymaga, aby punkt wejścia CLI `audit` odrzucał profile z `auditEligible: false`. Potrzebny jest test odmowy i test architektury wykluczający odwołania do `docker-desktop-dev` w `src/cli`.
