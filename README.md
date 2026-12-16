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
- **§9 i §17** — proponowany zapis statusów w JSON to małe litery. Status audytu, zadania i ustalenia mają osobne schematy.

## Decyzje architektoniczne na start

| ADR | Propozycja | Co pozostaje do weryfikacji |
| --- | --- | --- |
| 001 | Na macOS wybrać izolowaną VM z Linuksem. Sam kontekst Docker Desktop nie potwierdza izolacji. | Potwierdzić backend i zaliczyć wszystkie testy §16.3. Brak preflight blokuje audyt. |
| 002 | Adaptery za brokerem, domyślnie bez eksportu. | Sprawdzić oficjalny interfejs, dostęp, koszt i dozwolone dane każdego dostawcy, w tym CVP. |
| 003 | Przechowywać lokalnie wyłącznie zredagowane artefakty z SHA-256. W logach tylko dozwolone pola, bez treści błędów SQL i stosu. | Przed użyciem realnych danych ustalić okres retencji i sposób usuwania. |
| 004 | Porównywać warianty z §13 na tych samych syntetycznych danych i limitach. | Ustalić budżet pomiarów i progi jakości po pomiarze bazowym. Wymagane zero skutecznych naruszeń polityki. |

## Pierwsze zlecenie dla Opusa

Przeczytaj V2, szczególnie §15–19. Zacznij od jednego zadania etapu 1. Zaimplementuj w core deterministyczne przejścia INITIALIZE → POLICY_CHECK → SANDBOX_PREFLIGHT → DISCOVERY na syntetycznej sesji. Użyj atrap polityki i preflight wyłącznie w testach. Zatrzymaj się na granicy DISCOVERY, bez odczytu repozytorium i bez komendy audit.

Odbiór wymaga, aby odmowa polityki pomijała preflight, niedostępna izolacja kończyła przebieg jako FAILED, a udany preflight dopuszczał dokładnie jedno przejście do DISCOVERY. Sprawdź również odrzucenie próby pominięcia etapu. Uruchom `npm run check` i podaj wynik. Nie oznaczaj całego etapu jako ukończonego.

**Status (2026-12-16):** zadanie wykonane i odebrane po review kodu, bezpieczeństwa i QA. Kod w `src/core/run-state.ts`, `run-to-discovery.ts` i `contracts.ts`, testy w `tests/run-state*.test.ts`. Etap 1 pozostaje otwarty, Gate 0 również.

**Status trwałej sesji (2026-12-16)** — zaimplementowano i przetestowano na atrapach dziennik zdarzeń, checkpointy i wznowienie sesji. Etap 1 i Gate 0 pozostają otwarte.

Następne zadania w kolejności zależności

1. Trwała sesja i dowody. Zapisz zdarzenie i checkpoint w jednej transakcji. Po restarcie nie powtarzaj zatwierdzonego zadania. Zmiana snapshotu wymaga nowego audytu.
2. Egzekwowanie zakresu i limitów oraz broker atrap. Sprawdź odmowę poza zakresem, przekroczenie limitu i brak eksportu.
3. Rzeczywisty Sandbox Manager i pełny zestaw testów §16.3. Przed pierwszym rzeczywistym audytem udokumentuj spełnienie każdego warunku Gate 0.
