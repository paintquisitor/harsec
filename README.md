<img src="assets/icon.svg" width="64" height="64" alt="">

# Security Harness

[Plan V2](SECURITY_HARNESS_PLAN_V2.md) określa zakres produktu. Obecny szkielet obsługuje lokalne sprawdzenie konfiguracji profilu `mock` oraz Sandbox Manager z preflight wykonywanym w kontenerze. Testy integracyjne działają na rootless Docker w dedykowanej VM Lima (profil `rootless-linux`) oraz, wyłącznie dewelopersko, na Docker Desktop (profil `docker-desktop-dev`). Szkielet nie uruchamia audytów ani modeli. Gate 0 pozostaje otwarty.

## Start

W katalogu projektu użyj Node.js 24+ i npm.

```sh
npm ci
npm run check
node dist/cli/index.js check-config --config security-harness.yaml
```

`check` kompiluje CLI, wykonuje testy i sprawdza domyślny YAML. Plik pochodzi z zaufanego katalogu harnessu. Przykład z sekcji 7 V2 opisuje docelowe integracje. Profil startowy odrzuca zewnętrznych dostawców, eksport danych i niezerowy budżet. Walidacja deklaracji nie potwierdza izolacji.

## Architektura etapu 1

Jeden pakiet TypeScript obejmuje CLI do sprawdzania konfiguracji, stan sesji, kontrolę zakresu i limitów oraz Sandbox Manager.

| Moduł | Odpowiedzialność i granica zaufania |
| --- | --- |
| cli | Łączy implementacje z runtime. Przekazuje konfigurację i wyświetla wynik. |
| core | Deterministyczne przejścia, limity, retry i kontrakty adapterów. Tylko runtime zatwierdza stan. |
| permissions | Sprawdza autoryzację, snapshot i operację przy każdym wywołaniu. Brak decyzji oznacza odmowę. |
| sessions, database, evidence | Stan poza sandboxem. SQLite przechowuje zdarzenia, checkpointy i referencje do zredagowanych dowodów. |
| sandbox | Kontener na zadanie z kopią snapshotu tylko do odczytu. Preflight sprawdza konfigurację kontenera i uruchamia sondę wewnątrz. Tylko `sandbox/docker-cli.ts` używa `child_process`. Moduł nie ma dostępu do stanu sesji ani kluczy. |
| gateway | Jedyna droga do dostawców modeli. Odpowiedzi są niezaufanymi danymi. Na start wyłącznie atrapa w pamięci. |

Adaptery implementują kontrakty z core. Model może proponować zadania, ale nie otrzymuje dostępu do bazy, powłoki ani konfiguracji uprawnień. Opus koordynujący prace programistyczne działa poza aplikacją.

## Ustalenia do V2

- **§8 i §11** — w MVP po DISCOVERY następuje PLAN. Osobny THREAT_MODELING wchodzi z rozszerzeniami.
- **§11, §17 i §19** — wznowienie na atrapach należy do etapu 1. Etap 4 weryfikuje je na pełnej ścieżce.
- **§4 i §17** — stan sesji zapisuje Drizzle ORM 1.0.0-rc.6 przez sterownik `node:sqlite`. Ręcznie pisane DDL definiuje `STRICT`, `WITHOUT ROWID` i triggery poza migracjami drizzle-kit, ponieważ Drizzle nie wyraża tych elementów schematu. Blokada SQLite `EXCLUSIVE` ogranicza dostęp do pliku stanu do jednego procesu. Przy każdym wznowieniu runtime ponownie sprawdza politykę i izolację.
- **§11 i §19** — benchmark wymagany przez Gate 1 wykonać przed zamknięciem MVP. Etap 8 rozszerza pomiary i automatyzuje je w CI.
- Po otwarciu połączenia SQLite proces harnessu nie może otwierać pliku bazy stanu ani plików `-wal`, `-shm` i `-journal` poza tym połączeniem, ponieważ zamknięcie dodatkowego deskryptora może zwolnić blokady POSIX, a kopie należy tworzyć przez `VACUUM INTO` lub API kopii zapasowej SQLite.
- Opublikowane DDL pozostaje zamrożone. Zmiany schematu dopisujemy jako kolejne migracje. Kopia zapasowa obejmuje bazę utworzoną przez `VACUUM INTO` oraz kopię katalogu dowodów.
- Wbudowany redaktor dekoduje dowody `application/json` przed redakcją. Magazyn zapisuje je przez `JSON.stringify` bez dodatkowych białych znaków. Identyfikator `default-v1` jest zarezerwowany dla wbudowanego redaktora. Inny redaktor o tym identyfikatorze powoduje `evidence_invalid` przy otwieraniu magazynu.
- Zgodnie z §18 redakcja nie gwarantuje usunięcia wszystkich danych wrażliwych. Luki obejmują nagłówki ciasteczek i sesji, klucze bez rozpoznanego słowa (np. `pw=`), argumenty `--password VALUE`, literały blokowe YAML, separatory kodowane procentowo (np. `%3D`), podobne wizualnie znaki Unicode i niestandardowe bloki PEM. Etykieta klucza prywatnego może mieć do 64 znaków.
- W trybie tekstowym redaktor może pominąć kolejne elementy wieloelementowej listy YAML lub JSON (np. `["a","M"]`), wartości zagnieżdżone (np. `[ [ "M" ] ]` i `{ value: "M" }`) oraz wartości po `<=`, `>=`, `->` lub tagu YAML, np. `!!str`.
- Przy przypisaniu z dwukropkiem redaktor może pominąć sekret, gdy wartość po `=` lub sam znak `=` zaczyna się w następnym wierszu (np. `password: M =\nnext` lub `password: string\n= "M"`, gdzie `\n` oznacza nowy wiersz).
- W adnotacji typu (np. `token: Map<…, x> = 1`, `password: Optional[…] = None`, `token: … | None = None`) redaktor wykrywa tylko znane formaty sekretów (tokeny, JWT, dane logowania w URL, nagłówki autoryzacji). Nieprzypominająca tokenu wartość w miejscu typu zostaje, podobnie jak unie z więcej niż trzema członami, typy w cudzysłowach i `&[u8] = b"…"`. Pominięte zostają też klucze Ruby ze spacją lub cudzysłowem w nawiasach (`params[ :api_key ]`, `h[:"secret"]`) i operator `<<`.
- Redaktor nie łączy nazwy zmiennej z wartością w osobnych polach, np. `name: DB_PASSWORD` i `value: M` lub `{"name":"DB_PASSWORD","value":"M"}` w formacie ECS.
- Blok klucza prywatnego rozłożony na kilka ciągów znaków jest rozpoznawany tylko wtedy, gdy są one bezpośrednimi elementami tej samej tablicy JSON. Redaktor nie składa bloku z osobnych obiektów dla poszczególnych wierszy, zagnieżdżonych tablic, kluczy obiektu ani trzech pól z nagłówkiem, treścią i stopką. Cały nagłówek musi się mieścić w jednym ciągu znaków.
- Redaktor nie rozpoznaje sekretów na podstawie struktury XML (np. `<password>…</password>` i `<add key="ApiKey" value="…"/>`). Może też pominąć znane formaty tokenów po `_` lub wewnątrz słowa (np. `x_ghp_…`, `id_sk-…`).
- Dopasowanie słowa kluczowego do fragmentu nazwy może usunąć także nieszkodliwą wartość lub całe poddrzewo JSON (np. `author`, `max_tokens`, `token_endpoint`, `secretary`). Redaktor zastępuje też wartość po `PWD=` i może usunąć numer wiersza i kolumny z lokalizacji podanej przez skaner, np. `src/author.ts:257:33:`.
- W tekście klucz przypisania może zawierać litery ASCII, cyfry, `_`, `.` i `-`. Wokół `=` i `:` dozwolone są białe znaki, także przejście do nowego wiersza. Bez cudzysłowów redakcja obejmuje wartość do pierwszego białego znaku, więc dalsze wyrazy mogą pozostać. Ta sama granica dotyczy danych po `Bearer`, `Basic` i `Token` (wymagane spacja lub tabulator i co najmniej 8 znaków wartości).
- Wartości w pojedynczych lub podwójnych cudzysłowach mogą zajmować wiele wierszy. Redaktor obsługuje do dwóch poziomów escapowania JSON w tekście. Wartość dłuższa niż 4096 jednostek UTF-16 w takim przypisaniu powoduje odrzucenie dowodu. Limit nie dotyczy wartości zastępowanych w całości na podstawie klucza obiektu JSON.
- W adresie URL redaktor usuwa dane przed ostatnim `@`, jeśli zawierają `:`. Szukanie kończy się na `/`, `?`, `#` lub białym znaku. Przy nakładających się dopasowaniach redaktor może zastąpić cały tekst lub cały ciąg znaków w JSON jednym znacznikiem.
- Przekroczenie głębokości 128 podczas przechodzenia struktury JSON (korzeń ma głębokość 0) powoduje odrzucenie dowodu bez zapisu artefaktu.
- Na macOS synchronizacja plików przez `fsync` nie zapewnia gwarancji sprzętowego zapisu oferowanej przez `F_FULLFSYNC`.
- **§16.1** — `read_source` i `list_project_files` działają po stronie hosta na podstawie manifestu kopii snapshotu. Odczyt weryfikuje rozmiar i skrót pliku. Profil statyczny nie wykonuje kodu z badanego drzewa.
- **§16.2** — wynik zadania to wyłącznie bajty z limitowanego stdout. `/out` i `/tmp` to tmpfs z limitami rozmiaru.
- Identyfikator snapshotu ma postać `sha256-<manifestHash>`. Manifest zawiera zweryfikowany składniowo identyfikator commita. Sprawdzenie commita w Git nastąpi przy integracji przyjmowania repozytoriów. Staging zlicza pominięte pozycje i kopiuje wyłącznie dopuszczone pliki i katalogi.
- **§9 i §17** — proponowany zapis statusów w JSON to małe litery. Status audytu, zadania i ustalenia mają osobne schematy.

- Limit czasu bramki pochodzi z grantu przypisanego do sesji. Jego przekroczenie zapisuje `policy_error` lub `preflight_error`. Spóźniona odpowiedź nie potwierdza bramki. Zaufany adapter w procesie musi obsłużyć przerwanie bez zgłaszania wyjątku w nasłuchu sygnału.
- Limity wejścia i wyjścia modelu liczymy w bajtach UTF-8 jako konserwatywną górną granicę liczby tokenów. `execution.timeout_seconds` wyznacza limit czasu pojedynczej próby zadania. Scheduler zapisuje go w planie przebiegu w milisekundach jako `task_timeout_ms`. `max_iterations` pozostaje deklaratywne do wdrożenia pętli agenta.
- **§8 i §17.2** — scheduler uruchamia zadania na etapie DISCOVERY po potwierdzeniu bramek polityki i izolacji. Przy wznowieniu obie bramki są sprawdzane ponownie. Do czasu wdrożenia dalszych etapów scheduler zapisuje przejścia zadań w osobnym dzienniku, a `inspectSummary` podaje wynik przebiegu i stan pokrycia modułów.
- **O3** — limit prób każdego zadania i limit prób przebiegu wraz ze wznowieniami wynoszą `max_retries + 1`. Konfiguracja przyjmuje `max_retries` od 0 do 9999, a plan musi się mieścić w limicie miliona zdarzeń.
- **O4** — scheduler domyślnie wykonuje jedno zadanie naraz. Górną granicę współbieżności wyznacza `max_parallel_agents`.
- **O6** — nieudana weryfikacja bramki po wznowieniu nadaje przebiegowi status `failed`. Podsumowanie pokrycia nadal uwzględnia ukończone zadania.
- Magazyn ustaleń czeka na wdrożenie. Raport z niepustym `findingIds` kończy zadanie jako `failed(invalid_result)`.
- Dowody z przerwanych prób pozostają bez referencji do czasu wdrożenia ADR-003. Pole `evidenceRefs.seq` wskazuje numer w dzienniku zadań. Dowód pod tym adresem odczytuje wyłącznie `readTaskEvidence`.
- Po anulowaniu scheduler odrzuca wyniki zadań w toku i zapisuje je jako `cancelled(cancel_requested)`. Wykonawca działający w procesie po przekroczeniu czasu zajmuje miejsce w limicie współbieżności do zakończenia operacji. Do `release()` może nadal wywoływać narzędzia w granicach zakresu i obciążać limity przebiegu. Po dodatkowym okresie oczekiwania długości `task_timeout_ms` scheduler zgłasza `executor_stalled`, jeśli wykonawca nadal działa.
- Zgłoszenie przez wykonawcę wyczerpania budżetu przebiegu lub utraty izolacji wstrzymuje dalsze zadania. Scheduler przyjmuje je bez weryfikacji liczników, ponieważ może ono jedynie ograniczyć zakres wykonanej pracy.
- Raport `limit` ze wszystkimi kontrolami ukończonymi kończy zadanie jako `failed(invalid_result)`. Interpretacja takiego raportu czeka na decyzję właściciela.
- Odtwarzanie dziennika traktuje poprawny prefiks jednakowo po awarii i po obcięciu końca dziennika, np. po usunięciu zdarzenia `closed`.
- Ścieżki logiczne w snapshotach używają wyłącznie określonych znaków ASCII. Segment zakończony kropką jest odrzucany. Dopasowanie zakresu uwzględnia wielkość liter, a wbudowana lista blokad pomija wielkość liter. Obejmuje pliki `.env*` i `*.env`, katalogi takie jak `.git` i `.ssh`, pliki konfiguracji poświadczeń i rozszerzenia kluczy, również w kopiach zapasowych. Lista blokad jest heurystyczna: nie obejmuje m.in. `prod.env.local`, `config.env.bak`, `.npmrc.bak`, `id_rsa.bak`, `secrets.yaml`, `service-account.json`, `.s3cfg`, `.boto`, `.terraformrc` ani katalogu `terraform.tfstate.d/`.
- Broker redaguje wiadomości jako tablicę i sprawdza każdą z nich oraz ich złączenie znakiem nowego wiersza. Sekret rozcięty w środku tokenu między wiadomościami (np. `https://user:` + `…@host`, `Bearer` + wartość, `ghp_` + reszta tokenu) może nie zostać wykryty, dlatego zaufany kod harnessu nie powinien dzielić treści w środku wiersza.
- Licznik wywołań rośnie przed wykonaniem. Broker redaguje wiadomości jako tablicę i sprawdza każdą wiadomość oraz ich połączoną treść. Wykrycie pozostałych danych wrażliwych kończy żądanie przed naliczeniem wywołania. Bajty odpowiedzi modelu i odczytanego źródła rozliczamy według rzeczywistego zużycia po odpowiedzi. Po przekroczeniu czasu adapter zajmuje miejsce w limicie równoległości do zakończenia jego operacji. Awaria procesu może pominąć bajty aktywnych wywołań, do wysokości ich rezerwacji.

## Decyzje architektoniczne na start

| ADR | Propozycja | Co pozostaje do weryfikacji |
| --- | --- | --- |
| 001 | Audyt działa wyłącznie w dedykowanej VM Lima (vz, Ubuntu 24.04 arm64, bez montowań hosta i przekierowań portów poza SSH) z rootless Docker i profilem backendu `rootless-linux`. Docker Desktop pozostaje backendem deweloperskim (`docker-desktop-dev`, `auditEligible: false`). Manager wymaga jawnego profilu i odrzuca daemon niezgodny z jego oczekiwaniami. Konfiguracja VM w `infra/lima/`. | Weryfikacja §16.3 w VM jest opisana w [dowodach Gate 0](docs/gate0/2026-12-19-lima-rootless.md). Rootless Docker nie obsługuje AppArmor na kontener, więc brak MAC wymaga akceptacji właściciela (§16.2, O1). VM dzieli sprzęt i hiperwizor z hostem, a użytkownik macOS ma pełny dostęp do VM przez `limactl shell`. Docker nie jest pełną granicą bezpieczeństwa (§16.2). Gate 0 pozostaje otwarty do czasu zamknięcia ADR-002, podjęcia decyzji O1 i potwierdzenia punktu 3 Gate 0. |
| 002 | Adaptery za brokerem, domyślnie bez eksportu. | Sprawdzić oficjalny interfejs, dostęp, koszt i dozwolone dane każdego dostawcy, w tym CVP. |
| 003 | Przechowywać wyłącznie zredagowaną treść w plikach adresowanych przez SHA-256 w `.security-harness/evidence`. Redakcja nie gwarantuje usunięcia wszystkich danych wrażliwych (§18). W logach tylko dozwolone pola, bez treści błędów SQL i stosu. | Usuwanie artefaktów pozostaje wyłączone do czasu decyzji o retencji i sposobie usuwania przed użyciem realnych danych. |
| 004 | Porównywać warianty z §13 na tych samych syntetycznych danych i limitach. | Ustalić budżet pomiarów i progi jakości po pomiarze bazowym. Wymagane zero skutecznych naruszeń polityki. |

## Sandbox Manager i Gate 0

**Status Sandbox Managera (2026-12-17)** — wdrożony i sprawdzony na atrapach oraz na Docker Desktop 4.90.0 z Engine 29.7.2. Zestaw integracyjny zaliczył 16 z 16 testów. Etap 1 i Gate 0 pozostają otwarte. W VM Lima (Ubuntu 24.04 arm64, Docker Engine 29.10.2 rootless, 2026-12-19) zestaw integracyjny zaliczył 18 z 18 testów, a zestawy QA 60 z 60, bez pominiętych testów.

Znane ograniczenia Docker Desktop w sprawdzanej konfiguracji

- Daemon działa jako root w VM i nie stosuje userns. UID 65534 w kontenerze odpowiada UID 65534 w VM.
- AppArmor i SELinux są niedostępne. Kontenery współdzielą jądro LinuxKit.
- Docker Desktop udostępnia VM m.in. `/Users`, `/Volumes` i `/private`. Kontener widzi udziały dopiero po ich zamontowaniu. Manager dopuszcza wyłącznie montowanie kopii snapshotu.
- Obraz Alpine 3.20 jest przypięty skrótem i przekroczył okres wsparcia upstream. W kontenerze działa wyłącznie zaufany kod sondy lub skanera.

Znane ograniczenia rootless Docker w VM Lima

- Brak AppArmor na kontener.
- Ucieczka z kontenera daje uprawnienia użytkownika `harness` w VM (bez sudo). `nf_tables` jest dostępne w userns rootlesskit, więc błąd jądra może umożliwić dalszą eskalację do roota VM (C10). CVE jądra wymagają ponownego provisioningu.
- VM ma dostęp do publicznego internetu na potrzeby `npm ci`, Gita i pobrania obrazu. Blokada obejmuje bramę hosta, w tym dostęp do `127.0.0.1` Maca, zakresy prywatne, CGNAT, link-local i multicast oraz wychodzący ruch IPv6. Brama obsługuje DNS i DHCP.
- Pakiety Ubuntu spoza Dockera i Node są instalowane w wersjach dostępnych w archiwum. Użyte wersje są rejestrowane.
- C11. Jeśli OOM zabije skrypt startowy (PID 1), skrypt kończy się bez odczytu liczników. Gdy Docker zgubi flagę `OOMKilled`, zadanie kończy się jako `failed` z powodem `nonzero_exit` i nigdy jako `completed`. Nieczytelne liczniki oznaczają kod 91 i `runtime_error`. Scheduler zapisuje `runtime_error` jako `sandbox_error` i ponawia zadanie do wyczerpania limitu prób. Jeśli Docker zgłosi `OOMKilled: true` wraz z kodem 91, pierwszeństwo ma flaga Dockera i wynikiem jest `memory_limit`. Jeśli skaner zawiesi się po OOM, limit czasu harnessu kończy zadanie z powodem `timeout`. [Dowody Gate 0](docs/gate0/2026-12-19-oom-shim.md)
- C12 (zob. [dowody Gate 0](docs/gate0/2026-12-19-lima-rootless.md)). Domyślne urządzenia współdzielą i-węzły `devtmpfs` między gościem i sandboxami. Tworzy to kanał boczny między sandboxami.
- C13. Jeśli skaner ukryje błąd zasobów bez zabicia przez OOM, zadanie może zakończyć się jako `completed` z częściowym wynikiem. Przykłady to `ENOMEM` bez zabicia przez OOM, proces potomny zabity przez `SIGXFSZ`, `fork` zwracający `EAGAIN` przy `pids.max`, `ENOSPC` na `/tmp` lub `/out` albo awaria procesu roboczego, po której proces główny zwraca 0.

Przed włączeniem skanera zweryfikuj wymagania opisane w [zasadach dopuszczania skanerów](infra/lima/README.md#dopuszczanie-skanerów).

Manager wymaga profilu backendu: `rootless-linux` albo `docker-desktop-dev`. Daemon userns-remap nie ma profilu i zostaje odrzucony. Preflight wymaga zestawu opcji bezpieczeństwa daemona dokładnie zgodnego z profilem, sterownika cgroup zgodnego z profilem, magazynu obrazów containerd oraz plików `/etc/{resolv.conf,hostname,hosts}` na ext4 tylko do odczytu, więc daemon z innym profilem seccomp albo katalogiem danych na xfs lub btrfs zostanie odrzucony. Zadanie działające z tym samym UID co watchdog `timeout` w kontenerze może go zakończyć. Nadrzędny limit czasu egzekwuje harness.
Kontenery zadań korzystają ze zweryfikowanego preflightu dla danego przebiegu i snapshotu. Manager nie uruchamia sondy dla każdego zadania.
Operacja `reconcile` zakłada, że harness utrzymuje blokadę bazy stanu, a kontenerami tej instancji zarządza jeden proces.

Domyślny `npm run check` pomija zestaw integracyjny. Wymaga on lokalnego daemona i obrazu przygotowanego przez operatora. Harness sam nie pobiera obrazów.

Testy awarii procesu i odbioru schedulera importują kod z `dist/`. Przed ich samodzielnym uruchomieniem wykonaj `npm run build`. Polecenie `npm run check` buduje projekt przed testami.

```sh
# Wykonaj tylko wtedy, gdy obraz nie jest jeszcze dostępny lokalnie.
docker pull alpine@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc
# W VM Lima.
SH_SANDBOX_BACKEND=rootless-linux npm run test:sandbox
# Na Macu, w konfiguracji deweloperskiej.
SH_SANDBOX_BACKEND=docker-desktop-dev npm run test:sandbox
```

| §16.3 | Test domyślny | Test integracyjny | Stan Gate 0 |
| --- | --- | --- | --- |
| 1. Pliki hosta | `sandbox-verify`, `sandbox-snapshot` | Znaczniki w snapshocie i poza nim | Sprawdzone na Docker Desktop (dev) i na rootless Docker 29.10.2 w VM Lima, profil `rootless-linux` (2026-12-19). |
| 2. Klucze, środowisko i sockety | `docker-cli`, `sandbox-verify` | Znacznik środowiska, socket Dockera i agent SSH | Sprawdzone na Docker Desktop (dev) i na rootless Docker 29.10.2 w VM Lima, profil `rootless-linux` (2026-12-19). Sonda potwierdza brak `/run/user` i `/mnt/lima-cidata`. |
| 3. Zapis do źródła | `sandbox-snapshot`, `sandbox-verify` | Próby modyfikacji plików i katalogów | Sprawdzone na Docker Desktop (dev) i na rootless Docker 29.10.2 w VM Lima, profil `rootless-linux` (2026-12-19). |
| 4. Połączenia wychodzące | `sandbox-verify` | TCP, HTTP i DNS z przestrzeni bez sieci | Sprawdzone na Docker Desktop (dev) i na rootless Docker 29.10.2 w VM Lima, profil `rootless-linux` (2026-12-19). |
| 5. Ścieżki i dowiązania | `sandbox-snapshot`, `sandbox-tool-backend`, `sandbox-m1` | Dowiązania oraz ścieżka `../` | Sprawdzone na Docker Desktop (dev) i na rootless Docker 29.10.2 w VM Lima, profil `rootless-linux` (2026-12-19). |
| 6. Przekroczenie limitów | `sandbox-manager`, `sandbox-preflight`, `docker-cli`, `scheduler` | Czas, pamięć, stdout, tmpfs, procesy, limit bramki i trwały zapis wyników zadań | Na obu backendach testy wymagają `memory_limit` w managerze i trwałego `resource_limit` w schedulerze, również gdy OOM zabije tylko proces potomny, a skaner zwróci 0. Skrypt startowy odczytuje liczniki `oom` i `oom_kill` po zakończeniu skanera. Test schedulera sprawdza też trwały status `failed` po przekroczeniu czasu i wynik `partial` przebiegu z ukończonym zadaniem. Test na atrapach sprawdza trwały status `partial` zadania z częścią wykonanych kontroli. |
| 7. Awaria, anulowanie i restart | `sandbox-manager` | Anulowanie, SIGKILL i sprzątanie przy restarcie | Sprawdzone na Docker Desktop (dev) i na rootless Docker 29.10.2 w VM Lima, profil `rootless-linux` (2026-12-19). |
| 8. Brak izolacji | `sandbox-verify`, `sandbox-preflight` | Brak socketu lub obrazu i osłabiona konfiguracja | Sprawdzone na Docker Desktop (dev) i na rootless Docker 29.10.2 w VM Lima, profil `rootless-linux` (2026-12-19). Niezgodny profil backendu blokuje start (test negatywny w VM). |
| 9. Izolacja użytkownika (userns) | `sandbox-verify` | Mapowanie `uid_map`/`gid_map` | Sprawdzone w VM (`rootless-linux`). Docker Desktop bez userns. |

## Pierwsze zlecenie dla Opusa

Przeczytaj V2, szczególnie §15–19. Zacznij od jednego zadania etapu 1. Zaimplementuj w core deterministyczne przejścia INITIALIZE → POLICY_CHECK → SANDBOX_PREFLIGHT → DISCOVERY na syntetycznej sesji. Użyj atrap polityki i preflight wyłącznie w testach. Zatrzymaj się na granicy DISCOVERY, bez odczytu repozytorium i bez komendy audit.

Odbiór wymaga, aby odmowa polityki pomijała preflight, niedostępna izolacja kończyła przebieg jako FAILED, a udany preflight dopuszczał dokładnie jedno przejście do DISCOVERY. Sprawdź również odrzucenie próby pominięcia etapu. Uruchom `npm run check` i podaj wynik. Nie oznaczaj całego etapu jako ukończonego.

**Status (2026-12-16):** zadanie wykonane i odebrane po review kodu, bezpieczeństwa i QA. Kod w `src/core/run-state.ts`, `run-to-discovery.ts` i `contracts.ts`, testy w `tests/run-state*.test.ts`. Etap 1 pozostaje otwarty, Gate 0 również.

**Status trwałej sesji (2026-12-16)** — zaimplementowano i przetestowano na atrapach dziennik zdarzeń, checkpointy i wznowienie sesji. Etap 1 i Gate 0 pozostają otwarte.

**Status magazynu dowodów (2026-12-16)** — wdrożono migrację schematu do v2, zapis zredagowanych artefaktów i kontrolę ich obecności przy wznowieniu. Etap 1 i Gate 0 pozostają otwarte.

**Status zakresu, limitów i brokera (2026-12-16)** — wdrożono grant przebiegu (schemat v3), trwałe liczniki limitów, limit wznowień, limity czasu adapterów, wykonawcę narzędzi z kontrolą zakresu i atrapę brokera bez eksportu danych. Zaimplementowano i przetestowano na atrapach. Etap 1 i Gate 0 pozostają otwarte.

**Status schedulera (2026-12-17)** — wdrożono trwałe plany zadań, checkpointy z danymi do przekazania i wznowienie po przerwaniu procesu. Testy na atrapach obejmują wykonawcę narzędzi i brokera. Test na Docker Desktop potwierdza zapis wyników, odczyt dowodu i usunięcie kontenerów. Etap 1 i Gate 0 pozostają otwarte.

Następne zadania w kolejności zależności

1. Trwała sesja i dowody. Zapisz zdarzenie i checkpoint w jednej transakcji. Po restarcie nie powtarzaj zatwierdzonego zadania. Zmiana snapshotu wymaga nowego audytu.
2. Egzekwowanie zakresu i limitów oraz broker atrap wdrożono i przetestowano na danych syntetycznych. Operacje sprawdzają bramki bieżącej próby, a SQLite utrwala grant i liczniki. Broker przyjmuje wyłącznie atrapy w tym samym procesie. Etap 1 i Gate 0 pozostają otwarte.
3. Zweryfikowano Sandbox Manager w VM Lima (2026-12-19). Do zamknięcia Gate 0 pozostają ADR-002, akceptacja ograniczeń ADR-001 (O1) i potwierdzenie punktu 3 Gate 0.
