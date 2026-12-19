# VM Lima dla Security Harness

Profil `rootless-linux` używa Dockera uruchomionego jako `harness` (UID 1500)
w dedykowanej VM z Ubuntu 24.04 arm64. Szablon wymaga hosta Apple Silicon
i Lima w wersji co najmniej 2.3.0. Tryb `plain` wyłącza montowania hosta
i automatyczne przekierowania portów. Pozostaje lokalny port SSH Lima.

## Utworzenie VM

Uruchom polecenia z katalogu głównego repozytorium na macOS. Sprawdź,
czy w katalogu `_config` Lima nie ma `default.yaml` ani `override.yaml`.
Lima może utworzyć katalog podczas zakładania instancji. Jeśli któryś
z plików istnieje, przerwij i skonsultuj konfigurację z właścicielem.

```sh
brew install lima
limactl --version
limactl validate infra/lima/security-harness.yaml
df -h /System/Volumes/Data
limactl create --name=security-harness infra/lima/security-harness.yaml
limactl start security-harness
limactl list --json security-harness
bash infra/lima/evidence-host.sh
df -h /System/Volumes/Data
```

Walidacja musi zakończyć się bez ostrzeżeń o nieznanych polach. Oczekiwane
parametry instancji to `vz`, `aarch64`, 4 CPU, 4 GiB RAM, 15 GiB dysku,
`plain: true` i pusta lista montowań. Po utworzeniu VM na hoście muszą
pozostać co najmniej 3 GB wolnego miejsca.

Każda zmiana szablonu wymaga odtworzenia VM. Zatrzymaj instancję, usuń ją
poleceniem `limactl delete security-harness`, a następnie wykonaj powyższe
polecenia `limactl create` i `limactl start`. Jeśli skrypt startowy wykona
się w instancji aprowizowanej przed zmianą montowań, ponownie zastosuje
reguły zapory ruchu wychodzącego. Brak wymaganych montowań zatrzyma
utwardzanie bez zapisania `boot-hardening.ok`, więc test gotowości zakończy
się niepowodzeniem.

## Weryfikacja konfiguracji

Jako administrator VM sprawdź znacznik
`/var/lib/security-harness/provision-v1-node24.24.0-docker29.10.2-containerd2.4.3.done`
i dziennik `/var/log/cloud-init-output.log`. Jednostki systemowe
`docker.service`, `docker.socket` i `containerd.service` mają być zamaskowane,
a `/var/run/docker.sock` ma być nieobecny. Ograniczenie AppArmor
`kernel.apparmor_restrict_unprivileged_userns` ma mieć wartość 1. Sprawdź brak
montowań virtiofs, 9p i sshfs. Użytkownik `harness` ma jedną grupę o tej samej
nazwie, brak uprawnień sudo, katalog domowy o trybie 0750 oraz rozłączne
zakresy `655360:65536` w `/etc/subuid` i `/etc/subgid`.

Przy każdym starcie VM opcje montowania `/home` i `/tmp` muszą zawierać
`nosuid` i `nodev`. Wpisy w `/etc/fstab` montują oba katalogi na nich samych,
dzięki czemu migawki udostępniane kontenerom jako `/snapshot` dziedziczą oba
ograniczenia, także po przełączeniu montowania na tryb tylko do odczytu.

Połączenia z gościa do `192.168.5.2:22` oraz `192.168.5.2:18080` mają się
nie udać. Na czas drugiej próby uruchom na Macu
`nc -l 127.0.0.1 18080`, sprawdź, czy nasłuchuje, i zakończ go po próbie.
Sprawdź, czy rośnie licznik reguły blokującej połączenie z bramą
`192.168.5.2` w tabeli nftables `inet sh_guard`. Sprawdź też licznik
blokady zakresów prywatnych podczas próby połączenia z adresem LAN Maca
na porcie z aktywnym nasłuchem. Zapytanie
`resolvectl query --cache=no download.docker.com` oraz połączenie HTTPS
z tym adresem mają się udać, a próba `curl -6` ma się nie udać.
Skrypt `bash infra/lima/evidence-host.sh` ma pokazać, że agent Limy
nasłuchuje wyłącznie na `127.0.0.1`, na porcie SSH (TCP) oraz portach DNS
hostResolver (TCP i UDP), i nie ma innych nasłuchów.

```sh
limactl shell security-harness sudo -iu harness bash -l
docker --host unix:///run/user/1500/docker.sock info \
  --format '{{json .SecurityOptions}} {{.CgroupDriver}} {{.Driver}} {{json .DriverStatus}} {{json .Warnings}}'
```

Oczekiwany wynik

```text
["name=seccomp,profile=builtin","name=rootless","name=cgroupns"] systemd overlayfs [["driver-type","io.containerd.snapshotter.v1"]] null
```

Przy rozbieżności zapisz wynik i przerwij weryfikację. Sprawdź kontrolery
`cpu`, `memory` i `pids` w
`/sys/fs/cgroup/user.slice/user-1500.slice/user@1500.service/cgroup.controllers`
oraz tryb 0700 i właściciela UID 1500 katalogu `/run/user/1500`.

## Testy i zbieranie dowodów

W VM użyj zweryfikowanego commita z `main`, Node.js v24.24.0 i `npm ci`.
Uruchom `npm run check`. Pobierz przypięty obraz przez jawny socket i sprawdź
zgodność identyfikatora z digestem oraz architekturę `arm64`.

```sh
docker --host unix:///run/user/1500/docker.sock pull \
  alpine@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc
export SH_SANDBOX_BACKEND=rootless-linux
SH_SANDBOX_REPORT=1 npm run test:sandbox
SH_SANDBOX_IT=1 npx vitest run tests/sandbox.qa.test.ts tests/scheduler.qa.test.ts
docker --host unix:///run/user/1500/docker.sock ps -aq --filter label=io.security-harness.instance
bash infra/lima/evidence-guest.sh 18080   # na Macu musi działać nasłuch nc -l 127.0.0.1 18080
```

Zapisz raport preflight, liczbę wykonanych testów oraz wyniki prób
negatywnych z profilem Desktop i z zatrzymanym daemonem rootless.
Wynik pozytywny wymaga zera testów pominiętych, zera testów
niezaliczonych i pustej listy kontenerów z etykietą harness.
Administrator może zebrać stan nftables i uprawnienia sudo przez
`bash infra/lima/evidence-guest.sh --admin`. Przenieś wyniki na hosta
poleceniem `limactl copy` zainicjowanym na Macu.
Próba LAN wymaga adresu IPv4 Maca i osobnego portu, np.
`bash infra/lima/evidence-guest.sh 18080 "$MAC_LAN_IP" 18081`. Na tym porcie
Maca musi działać nasłuch na wszystkich interfejsach (np.
`nc -l 0.0.0.0 18081`) lub na jego adresie LAN. Można też użyć istniejącej
usługi nasłuchującej na `*:7000`, podając port 7000. Dowodem blokady jest
wzrost licznika odrzuceń dla zakresów prywatnych w tabeli `inet sh_guard`.
Porównaj licznik za pomocą `bash infra/lima/evidence-guest.sh --admin`
przed próbą i po niej.

Profil `docker-desktop-dev` służy wyłącznie do testów deweloperskich
(`SH_SANDBOX_BACKEND=docker-desktop-dev npm run test:sandbox` na Macu).
Nigdy nie dopuszcza audytu.

## Dopuszczanie skanerów

- Przypięty obraz musi zawierać powłokę POSIX `/bin/sh` oraz `/bin/busybox` z poleceniem `timeout`.
- Skaner musi kończyć się niezerowym kodem po każdym błędzie zasobów lub nieprawidłowym zakończeniu procesu roboczego. Zweryfikuj to osobno dla każdego skanera przed dopuszczeniem (C13).
- Skanery z obrazami distroless wymagają osobnego ADR, np. dla obrazu pochodnego ze statycznym BusyBoxem.
- Preflight i zadania korzystają z tego samego obrazu. Jeśli konfiguracja zacznie obsługiwać różne obrazy dla poszczególnych zadań, każdy obraz musi przejść preflight przed uruchomieniem zadań.

## Ograniczenia

**C11. Utrata powiadomienia o zabiciu skryptu startowego przez OOM.**
Jeśli OOM zabije skrypt startowy (PID 1), skrypt kończy się bez odczytu
liczników. Gdy Docker zgubi flagę `OOMKilled`, zadanie kończy się jako
`failed` z powodem `nonzero_exit` (w schedulerze `invalid_result`) i
nigdy jako `completed`. Nieczytelne liczniki oznaczają kod 91 i
`runtime_error`. Scheduler zapisuje `runtime_error` jako `sandbox_error`
i ponawia zadanie do wyczerpania limitu prób. Jeśli Docker zgłosi
`OOMKilled: true` wraz z kodem 91, pierwszeństwo ma flaga Dockera
i wynikiem jest `memory_limit`. Jeśli skaner zawiesi się po OOM, limit
czasu harnessu kończy zadanie z powodem `timeout`.

**C12. Współdzielone urządzenia w trybie rootless.** Sześć montowań
urządzeń współdzieli i-węzły `devtmpfs` gościa między wszystkimi
sandboxami i gościem. Proces o UID 65534 może obserwować dostęp przez
`inotify` lub zmieniać znaczniki czasu `/dev/null` i `/dev/urandom`.
Umożliwia to kanał boczny lub ukryty między sandboxami, bez ucieczki
z kontenera. Ryzyko rezydualne dla statycznych, zaufanych skanerów jest
niskie. Oceń je ponownie przed wdrożeniem `dynamic-local` lub równoległym
uruchamianiem skanerów dla wielu użytkowników.

**C13. Częściowy wynik po ukrytym błędzie zasobów.** Jeśli skaner ukryje
błąd zasobów bez zabicia przez OOM, zadanie może zakończyć się jako
`completed` z częściowym wynikiem. Przykłady to `ENOMEM` bez zabicia
przez OOM, proces potomny zabity przez `SIGXFSZ`, `fork` zwracający
`EAGAIN` przy `pids.max`, `ENOSPC` na `/tmp` lub `/out` albo
awaria procesu roboczego, po której proces główny zwraca 0.

- Rootless Docker nie zapewnia polityki MAC dla poszczególnych kontenerów.
  Decyzja właściciela O1 pozostaje otwarta.
- Ucieczka z kontenera może dać dostęp do stanu użytkownika `harness` w VM.
- VM współdzieli sprzęt i hiperwizor z hostem. Użytkownik macOS ma dostęp
  administracyjny przez `limactl shell`.
- Zapora gościa blokuje połączenia wychodzące do bramy hosta, zakresów
  prywatnych, CGNAT, adresów link-local i multicast oraz ruch IPv6.
  Zapora przepuszcza ruch lokalny wewnątrz VM, odpowiedzi na połączenia
  SSH Limy, zapytania DNS i odnowienia DHCP do bramy oraz publiczny ruch
  wychodzący IPv4. „Publiczny ruch wychodzący” obejmuje wszystko, co Mac
  routuje poza blokowanymi zakresami, w tym `198.18.0.0/15` używany przez
  OrbStack i VPN-y typu fake-IP oraz publiczny adres IP Maca osiągalny
  przez NAT hairpin.
- Wersje Ubuntu spoza przypiętych pakietów Dockera i containerd są
  rejestrowane. Node.js jest przypięty osobno.
