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

## Ograniczenia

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
