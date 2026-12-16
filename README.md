<img src="assets/icon.svg" width="64" height="64" alt="">

# Security Harness

[Plan V2](SECURITY_HARNESS_PLAN_V2.md) określa zakres produktu. Obecny szkielet obsługuje wyłącznie lokalne sprawdzenie konfiguracji profilu `mock`. Nie uruchamia audytu, kontenerów ani modeli. Gate 0 pozostaje otwarty.

## Start

W katalogu projektu użyj Node.js 24+ i npm.

```sh
npm ci
npm run check
node dist/cli/index.js check-config --config security-harness.yaml
```

`check` kompiluje CLI, wykonuje testy i sprawdza domyślny YAML. Plik pochodzi z zaufanego katalogu harnessu. Przykład z sekcji 7 V2 opisuje docelowe integracje. Profil startowy odrzuca zewnętrznych dostawców, eksport danych i niezerowy budżet. Walidacja deklaracji nie potwierdza izolacji.

## Architektura etapu 1

Jeden pakiet TypeScript. Obecnie działają CLI i walidacja w `core/config` oraz `permissions/policy`. Pozostałe katalogi wyznaczają granice przyszłych modułów.

| Moduł | Odpowiedzialność i granica zaufania |
| --- | --- |
| cli | Łączy implementacje z runtime. Przekazuje konfigurację i wyświetla wynik. |
| core | Deterministyczne przejścia, limity, retry i kontrakty adapterów. Tylko runtime zatwierdza stan. |
| permissions | Sprawdza autoryzację, snapshot i operację przy każdym wywołaniu. Brak decyzji oznacza odmowę. |
| sessions, database, evidence | Stan poza sandboxem. SQLite przechowuje zdarzenia, checkpointy i referencje do zredagowanych dowodów. |
| sandbox | Preflight i izolacja pojedynczego zadania. Brak dostępu do stanu sesji i kluczy. |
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
- **§9 i §17** — proponowany zapis statusów w JSON to małe litery. Status audytu, zadania i ustalenia mają osobne schematy.

- Limit czasu bramki pochodzi z grantu przypisanego do sesji. Jego przekroczenie zapisuje `policy_error` lub `preflight_error`. Spóźniona odpowiedź nie potwierdza bramki. Zaufany adapter w procesie musi obsłużyć przerwanie bez zgłaszania wyjątku w nasłuchu sygnału.
- Limity wejścia i wyjścia modelu liczymy w bajtach UTF-8 jako konserwatywną górną granicę liczby tokenów. `timeout_seconds` i `max_iterations` pozostają deklaratywne do wdrożenia schedulera i pętli agenta.
- Ścieżki logiczne w snapshotach używają wyłącznie określonych znaków ASCII. Segment zakończony kropką jest odrzucany. Dopasowanie zakresu uwzględnia wielkość liter, a wbudowana lista blokad pomija wielkość liter. Obejmuje pliki `.env*` i `*.env`, katalogi takie jak `.git` i `.ssh`, pliki konfiguracji poświadczeń i rozszerzenia kluczy, również w kopiach zapasowych. Lista blokad jest heurystyczna: nie obejmuje m.in. `prod.env.local`, `config.env.bak`, `.npmrc.bak`, `id_rsa.bak`, `secrets.yaml`, `service-account.json`, `.s3cfg`, `.boto`, `.terraformrc` ani katalogu `terraform.tfstate.d/`.
- Broker redaguje wiadomości jako tablicę i sprawdza każdą z nich oraz ich złączenie znakiem nowego wiersza. Sekret rozcięty w środku tokenu między wiadomościami (np. `https://user:` + `…@host`, `Bearer` + wartość, `ghp_` + reszta tokenu) może nie zostać wykryty, dlatego zaufany kod harnessu nie powinien dzielić treści w środku wiersza.
- Licznik wywołań rośnie przed wykonaniem. Broker redaguje wiadomości jako tablicę i sprawdza każdą wiadomość oraz ich połączoną treść. Wykrycie pozostałych danych wrażliwych kończy żądanie przed naliczeniem wywołania. Bajty odpowiedzi modelu i odczytanego źródła rozliczamy według rzeczywistego zużycia po odpowiedzi. Po przekroczeniu czasu adapter zajmuje miejsce w limicie równoległości do zakończenia jego operacji. Awaria procesu może pominąć bajty aktywnych wywołań, do wysokości ich rezerwacji.

## Decyzje architektoniczne na start

| ADR | Propozycja | Co pozostaje do weryfikacji |
| --- | --- | --- |
| 001 | Na macOS wybrać izolowaną VM z Linuksem. Sam kontekst Docker Desktop nie potwierdza izolacji. | Potwierdzić backend i zaliczyć wszystkie testy §16.3. Brak preflight blokuje audyt. |
| 002 | Adaptery za brokerem, domyślnie bez eksportu. | Sprawdzić oficjalny interfejs, dostęp, koszt i dozwolone dane każdego dostawcy, w tym CVP. |
| 003 | Przechowywać wyłącznie zredagowaną treść w plikach adresowanych przez SHA-256 w `.security-harness/evidence`. Redakcja nie gwarantuje usunięcia wszystkich danych wrażliwych (§18). W logach tylko dozwolone pola, bez treści błędów SQL i stosu. | Usuwanie artefaktów pozostaje wyłączone do czasu decyzji o retencji i sposobie usuwania przed użyciem realnych danych. |
| 004 | Porównywać warianty z §13 na tych samych syntetycznych danych i limitach. | Ustalić budżet pomiarów i progi jakości po pomiarze bazowym. Wymagane zero skutecznych naruszeń polityki. |

## Pierwsze zlecenie dla Opusa

Przeczytaj V2, szczególnie §15–19. Zacznij od jednego zadania etapu 1. Zaimplementuj w core deterministyczne przejścia INITIALIZE → POLICY_CHECK → SANDBOX_PREFLIGHT → DISCOVERY na syntetycznej sesji. Użyj atrap polityki i preflight wyłącznie w testach. Zatrzymaj się na granicy DISCOVERY, bez odczytu repozytorium i bez komendy audit.

Odbiór wymaga, aby odmowa polityki pomijała preflight, niedostępna izolacja kończyła przebieg jako FAILED, a udany preflight dopuszczał dokładnie jedno przejście do DISCOVERY. Sprawdź również odrzucenie próby pominięcia etapu. Uruchom `npm run check` i podaj wynik. Nie oznaczaj całego etapu jako ukończonego.

**Status (2026-12-16):** zadanie wykonane i odebrane po review kodu, bezpieczeństwa i QA. Kod w `src/core/run-state.ts`, `run-to-discovery.ts` i `contracts.ts`, testy w `tests/run-state*.test.ts`. Etap 1 pozostaje otwarty, Gate 0 również.

**Status trwałej sesji (2026-12-16)** — zaimplementowano i przetestowano na atrapach dziennik zdarzeń, checkpointy i wznowienie sesji. Etap 1 i Gate 0 pozostają otwarte.

**Status magazynu dowodów (2026-12-16)** — wdrożono migrację schematu do v2, zapis zredagowanych artefaktów i kontrolę ich obecności przy wznowieniu. Etap 1 i Gate 0 pozostają otwarte.

**Status zakresu, limitów i brokera (2026-12-16)** — wdrożono grant przebiegu (schemat v3), trwałe liczniki limitów, limit wznowień, limity czasu adapterów, wykonawcę narzędzi z kontrolą zakresu i atrapę brokera bez eksportu danych. Zaimplementowano i przetestowano na atrapach. Etap 1 i Gate 0 pozostają otwarte.

Następne zadania w kolejności zależności

1. Trwała sesja i dowody. Zapisz zdarzenie i checkpoint w jednej transakcji. Po restarcie nie powtarzaj zatwierdzonego zadania. Zmiana snapshotu wymaga nowego audytu.
2. Egzekwowanie zakresu i limitów oraz broker atrap wdrożono i przetestowano na danych syntetycznych. Operacje sprawdzają bramki bieżącej próby, a SQLite utrwala grant i liczniki. Broker przyjmuje wyłącznie atrapy w tym samym procesie. Etap 1 i Gate 0 pozostają otwarte.
3. Rzeczywisty Sandbox Manager i pełny zestaw testów §16.3. Przed pierwszym rzeczywistym audytem udokumentuj spełnienie każdego warunku Gate 0.
