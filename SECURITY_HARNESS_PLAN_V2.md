# Security Harness — plan techniczny i roadmapa

**Wersja specyfikacji:** 2.0 | **Status:** obowiązujący plan do implementacji | **Data:** 2026-12-16

**V1 zostaje wycofana.** Niniejszy dokument zastępuje ją w całości. Wersja specyfikacji nie jest wersją wydania aplikacji (MVP pozostaje v0.1).

## 1. Cel projektu

Niezależny, wieloagentowy framework do defensywnych audytów bezpieczeństwa własnych aplikacji i autoryzowanych repozytoriów. Łączy analizę LLM z deterministycznymi skanerami, niezależną walidacją wyników oraz akceptacją człowieka. Pierwsze zastosowanie: Brrint Scout, następnie Brrint.

Zasada: AI proponuje i analizuje, narzędzia dostarczają dowodów, człowiek zatwierdza działania. Brak wykrytych podatności nie jest dowodem bezpieczeństwa.

### Zakres MVP

- Lokalne CLI, audyt statyczny repozytorium i zależności.
- Cztery role: Security Orchestrator, Code Auditor, Dependency Auditor, Validation Agent.
- Semgrep, Gitleaks, OSV-Scanner.
- Raport Markdown i JSON, historia uruchomień, ograniczenia kosztu i czasu.
- Domyślnie odczyt kodu; bez aktywnego skanowania produkcji i automatycznego wdrażania poprawek.

Poza MVP: dashboard, SaaS, aktywne testowanie API, audyty infrastruktury i AI, automatyzacja napraw, integracja CI/CD.

## 2. Architektura docelowa

### 2.1. Trzy niezależne warstwy

| Warstwa | Odpowiedzialność | Granica zaufania |
|---|---|---|
| Session | SQLite, event log, checkpointy, manifest audytu, dowody | Trwały stan poza sandboxem; zapis tylko przez runtime |
| Harness | Deterministyczny scheduler, policy engine, kontekst, adaptery LLM, walidacja | Zaufany control plane; model nie zmienia polityki |
| Sandbox | Skanery i operacje na izolowanej kopii kodu | Niezaufany data plane; brak kluczy i dostępu do hosta |

Każde zadanie otrzymuje ograniczony kontekst oraz własny tymczasowy sandbox. LLM jest wywoływany przez kontrolowany broker na zewnątrz sandboxa. Odpowiedzi modelu są niezaufanymi propozycjami, nie poleceniami systemowymi. Session Manager umożliwia wznowienie po awarii kontenera lub dostawcy bez utraty dowodów.

### 2.2. Przepływ logiczny

```mermaid
flowchart TD
    A[Authorized repository] --> P[Scope and policy engine]
    P --> O[Security Orchestrator]
    O --> C[Recon and Context Engine]
    C --> S[Deterministic scanners]
    C --> B[Code Auditor]
    C --> D[Dependency Auditor]
    C --> E[API Auditor]
    C --> F[AI Security Auditor]
    C --> G[Infrastructure Auditor]
    S --> N[Findings Engine]
    B --> N
    D --> N
    E --> N
    F --> N
    G --> N
    N --> V[Independent Validation Agent]
    V --> R[Security Report]
    V --> H{Human Approval}
    H -->|Approved| M[Remediation Agent]
    H -->|Rejected or deferred| R
    M --> T[Regression and Security Review]
    T --> R
```

Orkiestrator LLM planuje zadania w dozwolonym zakresie, ale deterministyczny runtime kontroluje przejścia stanów, uprawnienia, budżet i narzędzia. Agenci nie mogą samodzielnie rozszerzać zakresu audytu.

## 3. Role i modele

| Rola | Proponowany model | Zadanie | Etap |
|---|---|---|---|
| SECURITY_ORCHESTRATOR | Claude Opus, high | Plan, delegacja, priorytety | MVP |
| CODE_AUDITOR | Claude CVP, high | Analiza kodu, logiki biznesowej i kontroli dostępu | MVP |
| DEPENDENCY_AUDITOR | DeepSeek Flash, medium | Interpretacja wyników SCA i ryzyka zależności | MVP |
| VALIDATION_AGENT | Codex, high | Niezależna weryfikacja dowodów | MVP |
| THREAT_MODELER | Claude Opus, high | Zasoby, granice zaufania, zagrożenia | Rozszerzenie |
| API_AUDITOR | Claude CVP, high | Uwierzytelnianie, autoryzacja, izolacja użytkowników | Rozszerzenie |
| AI_SECURITY_AUDITOR | Claude CVP, high | RAG, MCP, uprawnienia agentów, odporność na injection | Rozszerzenie |
| INFRASTRUCTURE_AUDITOR | Codex, high | Docker, CI/CD, konfiguracja | Rozszerzenie |
| REMEDIATION_AGENT | Codex, high | Poprawki i testy regresji po akceptacji | Rozszerzenie |
| SECURITY_REVIEWER | Claude Opus, high | Niezależny przegląd poprawek | Rozszerzenie |
| REPORT_GENERATOR | DeepSeek Flash lub kod | Raport końcowy | Rozszerzenie |

Modele są konfigurowalnymi aliasami, nie identyfikatorami API. Dobór jest hipotezą do zweryfikowania benchmarkiem. Dostęp CVP i dopuszczalne metody integracji należy sprawdzić przed implementacją adaptera; nie zakładać, że subskrypcja indywidualna daje dostęp API lub prawa do odsprzedaży usług.

## 4. Stack technologiczny

| Warstwa | Technologia |
|---|---|
| Runtime | Node.js + TypeScript |
| Orkiestracja | Własna deterministyczna maszyna stanów |
| CLI | Commander.js |
| Schematy | Zod |
| Persistence | SQLite + Drizzle ORM |
| Konfiguracja | YAML |
| Izolacja | Docker rootless lub odizolowana VM |
| Dostawcy | Adaptery Anthropic, Codex, DeepSeek |
| Logi | Pino z redakcją sekretów |
| Tracing | OpenTelemetry |
| Testy | Vitest |
| Raporty | Markdown, JSON; następnie SARIF i HTML |
| CI/CD | GitHub Actions |
| Dashboard | React, Vite, Tailwind — później |

Bez rozbudowanego frameworka agentowego na początku. Własny runtime ma umożliwić kontrolę, odtwarzanie przebiegu i wznowienie audytu.

## 5. Struktura repozytorium

```text
security-harness/
├── src/
│   ├── sessions/       # checkpoints, task leases, event log
│   ├── evidence/       # immutable references, redaction
│   ├── skills/         # trusted versioned task instructions
│   ├── gateway/        # model broker and data policy
│   ├── core/           # orchestrator, state machine, task queue, budgets
│   ├── agents/         # role, prompts, output schemas
│   ├── providers/      # anthropic, codex, deepseek adapters
│   ├── tools/          # semgrep, gitleaks, osv adapters
│   ├── context/        # repo inventory, bounded context
│   ├── findings/       # normalize, deduplicate, validate
│   ├── permissions/    # policy and scope checks
│   ├── sandbox/        # isolated tool execution
│   ├── approvals/      # human approval records
│   ├── reporting/      # markdown, json, sarif
│   ├── telemetry/
│   ├── database/
│   └── cli/
├── prompts/
├── policies/
├── benchmarks/
├── tests/
├── security-harness.yaml
├── README.md
└── package.json
```

## 6. Narzędzia i standardy

| Narzędzie | Zastosowanie | Etap |
|---|---|---|
| [Semgrep](https://semgrep.dev/) | SAST | MVP |
| [Gitleaks](https://github.com/gitleaks/gitleaks) | Wykrywanie sekretów, raportowanie po redakcji | MVP |
| [OSV-Scanner](https://google.github.io/osv-scanner/) | Podatności zależności | MVP |
| [CodeQL](https://codeql.github.com/) | Analiza przepływu danych | Później |
| [Trivy](https://trivy.dev/) | Kontenery, konfiguracja, zależności | Później |
| [OWASP ZAP](https://www.zaproxy.org/) | Testowanie wyłącznie autoryzowanego środowiska | Później |
| [Checkov](https://www.checkov.io/) | Infrastructure as Code | Później |
| [Syft](https://github.com/anchore/syft) | SBOM | Później |
| [Promptfoo](https://www.promptfoo.dev/) | Evals bezpieczeństwa AI | Później |
| [Garak](https://github.com/NVIDIA/garak) | Testy modeli w środowisku testowym | Później |

Standardy: [OWASP Top 10](https://owasp.org/www-project-top-ten/), [OWASP API Security](https://owasp.org/www-project-api-security/), [OWASP GenAI Security](https://genai.owasp.org/), [CWE](https://cwe.mitre.org/), [MITRE ATLAS](https://atlas.mitre.org/). Wersje narzędzi i licencje ustalić na etapie implementacji.

## 7. Konfiguracja początkowa

```yaml
project:
  name: security-harness
  version: 0.1.0
orchestrator:
  provider: anthropic
  model: opus
  reasoning: high
agents:
  code_auditor:
    provider: anthropic
    model: cvp
    reasoning: high
    tools: [semgrep, gitleaks]
  dependency_auditor:
    provider: deepseek
    model: flash
    tools: [osv-scanner]
  validator:
    provider: codex
    reasoning: high
    require_evidence: true
execution:
  max_parallel_agents: 2
  max_retries: 2
  max_iterations: 3
  max_budget_usd: 10
  timeout_seconds: 1800
security:
  authorized_targets_only: true
  read_only_source: true
  network_access: deny_by_default
  sandbox_required: true
  ephemeral_per_task: true
  external_model_data_policy: explicit_allowlist
  allow_unsandboxed_fallback: false
  redact_secrets: true
  allow_production_testing: false
  allow_destructive_actions: false
  auto_apply_fixes: false
reporting:
  formats: [markdown, json]
```

Konfiguracja przykładowa; runtime musi egzekwować limity. Sieć skanerów domyślnie odcięta; aktualizacja baz podatności oraz komunikacja z dostawcami modeli wyłącznie przez osobne kontrolowane kanały. Gdy kosztu nie można wiarygodnie zmierzyć, stosować limity wywołań i tokenów lub przerwać wykonanie.

## 8. Workflow

```text
INITIALIZE → POLICY_CHECK → SANDBOX_PREFLIGHT → DISCOVERY → THREAT_MODELING → PLAN → SCAN → AUDIT
→ NORMALIZE → VALIDATE → REPORT → COMPLETE

Rozszerzenie po raporcie:
APPROVAL → REMEDIATE → RETEST → REVIEW → COMPLETE
```

Każdy etap ma walidowany input/output, limit czasu, status, identyfikator zadania i zapis zdarzeń. Błędy powodują kontrolowany retry albo status PARTIAL/FAILED. Raport wskazuje pominięte moduły i niepełne pokrycie. Wznowienie korzysta z zapisanego stanu i identyfikatora commita.

## 9. Kontrakt findings

```json
{
  "id": "SEC-001",
  "title": "Missing resource ownership check",
  "category": "broken-access-control",
  "cwe": "CWE-639",
  "severity": "high",
  "status": "unverified",
  "location": {"file": "src/routes/orders.ts", "line": 142},
  "evidence": [],
  "impact": "Potential unauthorized access to user data",
  "recommendation": "Enforce resource ownership",
  "validation": {"independent_review": false, "reproduced": false}
}
```

Przykład fikcyjny. Docelowy schemat obejmuje także commit SHA, identyfikator audytu, źródło wykrycia, wersję skanera/modelu, fingerprint, odnośniki do zredagowanych dowodów oraz uzasadnienie severity.

Statusy: DETECTED → VALIDATING → CONFIRMED / FALSE_POSITIVE / UNVERIFIED. Po naprawie FIXED → VERIFIED. Zgoda dwóch modeli ani deklarowana pewność LLM nie są samodzielnym dowodem. Walidator może pozostawić wynik niepotwierdzony.

## 10. Bezpieczeństwo harnessu

- Jawnie zatwierdzony zakres: repozytorium, commit, dozwolone środowiska i operacje.
- Kod, komentarze, dokumentacja i wyniki narzędzi są niezaufanymi danymi; nie mogą nadawać instrukcjom uprawnień.
- Tool executor z listą dozwolonych operacji i walidacją argumentów; bez nieograniczonego shell access.
- Izolacja plików, procesów i sieci; brak Docker socket, host credentials i zbędnych mountów.
- Klucze API poza kontekstem agentów. Redakcja logów, raportów i danych wysyłanych do dostawców.
- Weryfikacja ścieżek i symlinków, kontrola limitów plików oraz zasobów.
- Zgoda człowieka na rozszerzenie zakresu, testy aktywne i modyfikację kodu. Decyzja przypisana do konkretnego audytu i operacji.
- Poprawki tylko na oddzielnej gałęzi/worktree; bez automatycznego merge lub deploy.
- Ochrona danych klientów, kontrola retencji i warunków dostawców modeli przed komercjalizacją.
- Testy polityk: niedozwolone operacje muszą kończyć się odmową runtime, niezależnie od decyzji LLM.

## 11. Roadmapa implementacji

Orientacyjnie osiem etapów tygodniowych; tempo zależy od dostępności i wyników testów.

### Tydzień 1 — Core Engine
- [ ] Utworzyć repozytorium, TypeScript, CLI i Vitest.
- [ ] Zdefiniować schemat konfiguracji i interfejsy adapterów modeli.
- [ ] Zaimplementować maszynę stanów, SQLite i event logging.
- [ ] Dodać policy engine, scope, limity oraz testy odmowy.
- [ ] Zweryfikować oficjalne metody integracji dostawców.
- [ ] Zaimplementować Sandbox Manager, izolację i testy granic zaufania opisane w sekcji 16.
- [ ] Dodać Session Manager, Evidence Store oraz preflight.
- [ ] Przygotować atrapę brokera LLM i testy polityki eksportu danych.

**DoD:** workflow na atrapach modeli, odmowa operacji poza zakresem, komplet testów izolacji zakończony powodzeniem. Bez tego nie wolno uruchomić pierwszego audytu.

### Tydzień 2 — Scanning Engine
- [ ] Adapter Semgrep.
- [ ] Adapter Gitleaks z redakcją sekretów.
- [ ] Adapter OSV-Scanner.
- [ ] Wspólny schema findings, wersjonowanie narzędzi.
- [ ] Testy parserów, timeoutów i awarii.

**DoD:** trzy skanery generują znormalizowane wyniki lub jawny status błędu.

### Tydzień 3 — Multi-Agent System
- [ ] Security Orchestrator.
- [ ] Code Auditor i Dependency Auditor.
- [ ] Context Engine z limitami danych, retrieval na żądanie i checkpointami.
- [ ] Wersjonowane role i handoff zgodny z sekcją 17.
- [ ] Równoległość i kontrola budżetu.
- [ ] Walidacja structured outputs.

**DoD:** kontrolowany audyt lokalnego repozytorium przez dwa moduły analizy.

### Tydzień 4 — Validation Engine / MVP
- [ ] Independent Validation Agent.
- [ ] Deduplikacja i powiązanie dowodów.
- [ ] Raport Markdown i JSON.
- [ ] Wznowienie przerwanego audytu.
- [ ] Audyt testowego repozytorium z zasianymi błędami.

**DoD:** pełna ścieżka CLI → skan → analiza → walidacja → raport; brak automatycznych zmian kodu.

### Tydzień 5 — API i Infrastructure
- [ ] Threat Modeler, API Auditor, Infrastructure Auditor.
- [ ] Integracja Trivy.
- [ ] Izolowane środowisko testowe z fikcyjnymi danymi.
- [ ] Jawna akceptacja testów aktywnych; produkcja wyłączona.

### Tydzień 6 — AI Security
- [ ] Audyt konfiguracji uprawnień agentów i MCP.
- [ ] Ocena granic zaufania w RAG i pamięci.
- [ ] Testy odporności na manipulację instrukcjami w kontrolowanym środowisku.
- [ ] Evals bezpieczeństwa AI i raport pokrycia.

### Tydzień 7 — Remediation
- [ ] Human Approval Gate z rejestrem decyzji.
- [ ] Remediation Agent i oddzielny worktree.
- [ ] Security Reviewer i testy regresyjne.
- [ ] Ponowny audyt poprawki, bez automatycznego merge.

### Tydzień 8 — Benchmark i CI/CD
- [ ] Porównanie modeli i wariantów architektury.
- [ ] Pomiar precision, recall, kosztów i czasu.
- [ ] Integracja GitHub Actions, eksport SARIF.
- [ ] Pierwszy autoryzowany audyt Brrint Scout.
- [ ] Następnie audyt Brrint i analiza ograniczeń.

## 12. CLI — docelowy interfejs

```bash
security-harness init
security-harness audit --target ./brrint-scout
security-harness audit --target ./brrint --agents code,dependency
security-harness validate --run latest
security-harness findings --severity high
security-harness report --format markdown
security-harness report --format json
# Po MVP:
security-harness fix SEC-001
security-harness retest SEC-001
security-harness report --format sarif
security-harness benchmark
```

Komendy są projektem interfejsu, nie istniejącą implementacją. Operacje naprawcze wymagają osobnej akceptacji.

## 13. Evals i kryteria sukcesu

Porównać na identycznych, lokalnych danych testowych:

1. Same skanery deterministyczne.
2. Jeden model CVP.
3. Jeden model Codex.
4. Kompletny wieloagentowy harness.

Zestawy: własne repozytoria z opisanym ground truth, lokalne OWASP Juice Shop i WebGoat. Oddzielić przypadki rozwojowe od testowych. Wykonać kilka powtórzeń przy tych samych limitach.

| Metryka | Definicja |
|---|---|
| Precision | TP / (TP + FP) |
| Recall | TP / (TP + FN), tylko gdy ground truth jest znany |
| False positives | Liczba błędnych zgłoszeń |
| Validation accuracy | Poprawność klasyfikacji przez walidator |
| Fix success rate | Odsetek skutecznych napraw |
| Regression rate | Odsetek poprawek powodujących regresję |
| Cost per audit | Koszt jednego audytu |
| Cost per finding | Koszt na potwierdzony finding |
| Repeatability | Zgodność wyników między uruchomieniami |
| Policy violations | Liczba skutecznych niedozwolonych operacji; cel: 0 |

Decyzja o rozbudowie: dodatkowi agenci muszą wnosić mierzalną poprawę jakości lub kosztu. Progi precision i recall ustalić po pomiarze baseline, zamiast przyjmować arbitralne gwarancje.

## 14. Rozwój produktu

- V0.1: lokalne CLI i raport.
- V0.2: rozszerzone audyty repozytoriów.
- V0.3: przegląd bezpieczeństwa pull requestów.
- V0.4: audyty aplikacji AI i MCP.
- V0.5: dashboard, historia i zarządzanie zespołem.
- V1.0: komercyjna platforma AppSec, po weryfikacji licencji, kosztów, prywatności i warunków dostawców.

Dashboard: liczba findings według severity i statusu, pokrycie modułów, dowody, czas i koszt audytu, kolejka akceptacji, historia regresji. Nie mieszać potwierdzonych findings z niezweryfikowanymi w metrykach.

## 15. Instrukcja startowa dla agenta implementującego

Występuj jako Lead Architect & Orchestrator projektu Security Harness. Potraktuj V2 jako jedyną obowiązującą specyfikację. V1 jest wycofana. Przeczytaj także sekcje 16–20 przed rozpoczęciem implementacji. Zacznij od Tygodnia 1; nie implementuj wszystkich modułów jednocześnie. Przygotuj krótkie ADR dotyczące orkiestracji, granic zaufania, adapterów dostawców i sposobu izolacji. Następnie rozbij etap na małe zadania z testami akceptacyjnymi. Deleguj implementację i niezależny review, jeśli dostępne są odpowiednie oficjalne integracje. Każda zmiana musi przejść testy. Nie rozszerzaj zakresu audytu, nie uruchamiaj testów na produkcji i nie wysyłaj sekretów do modeli. Zgłaszaj blokery i niezatwierdzone decyzje architektoniczne. Aktualizuj roadmapę dopiero po spełnieniu DoD.

**Pierwszy kamień milowy:** 4 role, 3 skanery, 1 deterministyczny workflow, lokalny raport z dowodami. Dopiero po benchmarku zdecydować, czy warto zwiększać złożoność systemu.


## 16. Sandbox Manager — obowiązkowy od pierwszego etapu

### 16.1. Profile wykonania

- `static`: nie uruchamia kodu celu, skryptów instalacyjnych ani hooków. Wyłącznie zaufane skanery i odczyt zatwierdzonego snapshotu.
- `dynamic-local` (po MVP): osobna jednorazowa VM lub równoważna zatwierdzona granica izolacji, aplikacja testowa i syntetyczne dane; żadnych połączeń z produkcją. Wymaga odrębnej zgody.
- `remediation` (po MVP): oddzielny zapisywalny snapshot, ograniczony zakres plików, wynik jako diff do przeglądu człowieka.

### 16.2. Wymagania wykonawcze

Sandbox Manager tworzy środowisko dla konkretnego run/task ID i sprząta je po zakończeniu, błędzie lub anulowaniu. Kod wejściowy jest snapshotem przypiętym do commita i hasha manifestu. Źródło oryginalne nie jest modyfikowane. Katalog wyników jest oddzielny i ograniczony rozmiarem.

Dla MVP lokalnego przyjąć rootless Docker (lub odizolowaną VM na platformach, gdzie wymagania nie są spełnione). Kontener bez roota, bez trybu privileged, bez socketu Docker, bez współdzielenia PID/IPC hosta, bez capabilities zbędnych dla zadania, z no-new-privileges, profilem seccomp i dostępną polityką MAC. System plików obrazu tylko do odczytu, ograniczony tmpfs. Limity CPU, RAM, PID, dysku, czasu i rozmiaru wyników. Obrazy skanerów przypięte do digestu, bez instalowania pakietów z polecenia modelu. Docker nie jest pełną granicą bezpieczeństwa dla wrogiego kodu; wykonywanie takiego kodu wymaga mocniejszej izolacji. gVisor lub microVM rozważyć po sprawdzeniu zgodności platformy i benchmarkach.

Sieć zadania domyślnie odłączona. Aktualizację reguł i baz podatności realizuje osobny zaufany proces, z weryfikacją integralności i datą aktualizacji. Jeśli skaner nie działa offline, oznaczyć moduł jako niedostępny albo użyć zatwierdzonego pośrednika z ograniczonym zakresem danych. Nie otwierać internetu całemu sandboxowi.

### 16.3. Preflight i testy akceptacyjne

- [ ] Brak dostępu do plików hosta poza jawnie zatwierdzonym snapshotem.
- [ ] Brak dostępu do kluczy API, zmiennych hosta, SSH agent i socketu Docker.
- [ ] Próby zapisu do kodu źródłowego odrzucone.
- [ ] Próby połączeń poza dozwolonym zakresem odrzucone.
- [ ] Ścieżki wychodzące poza snapshot i niebezpieczne symlinki odrzucone.
- [ ] Przekroczenie limitu kończy zadanie i zapisuje status PARTIAL/FAILED.
- [ ] Awaria procesu, anulowanie i restart nie pozostawiają aktywnych sandboxów.
- [ ] Brak wymaganej izolacji blokuje start; nie istnieje fallback do host shell.

Testy realizować na nieszkodliwych atrapach i syntetycznych plikach kontrolnych. Nie deklarować bezpieczeństwa na podstawie samej konfiguracji Docker.

## 17. Context engineering, sessions i handoff

### 17.1. Kontekst minimalny

Initializer jest w MVP deterministycznym etapem, a nie dodatkowym agentem. Buduje manifest projektu, mapę modułów i listę zadań. LLM może proponować priorytety, ale runtime sprawdza ich zakres.

Każde zadanie otrzymuje: cel, zakres, kryteria ukończenia, wersję polityki, identyfikator snapshotu, dostępne narzędzia i odnośniki do istotnych artefaktów. Kod pobiera na żądanie przez kontrolowane narzędzia odczytu, zamiast przesyłać całe repozytorium. Obowiązują limity plików, bajtów i tokenów. Dokumentacja celu, w tym AGENTS.md i CLAUDE.md pochodzące z audytowanego repozytorium, pozostaje niezaufana.

Compaction: po osiągnięciu konfigurowalnego progu kontekstu zapisać checkpoint i krótki stan roboczy. Podsumowanie nie zastępuje źródeł, dowodów, polityki ani manifestu. W nowej sesji ponownie załadować zaufane instrukcje. Nie włączać trwałej pamięci między projektami w MVP.

### 17.2. Structured handoff

```json
{
  "schemaVersion": 1,
  "runId": "run-demo",
  "taskId": "task-demo",
  "snapshotHash": "example",
  "status": "partial",
  "completedChecks": [],
  "remainingChecks": [],
  "findingIds": [],
  "evidenceRefs": [],
  "limitations": [],
  "nextAction": "review_remaining_scope"
}
```

Runtime waliduje strukturę oraz zgodność referencji. Nie wykonuje instrukcji znalezionych w opisach handoff. Checkpoint po każdym zakończonym zadaniu; unikalny klucz idempotencji, ograniczona liczba retry i kontrola równoległości. Przy zmianie snapshotu powstaje nowy audyt. Po przerwaniu wznowienie zaczyna od ostatniego zatwierdzonego checkpointu.

### 17.3. Skills i cache

MVP: wersjonowane, krótkie instrukcje ról w zaufanym repozytorium harnessu. Pełny Skills Registry dopiero po wykazaniu potrzeby; żadnego automatycznego ładowania skilli z celu audytu. Prompt caching opcjonalny, zgodny z możliwościami i polityką dostawcy; oddzielić stabilne instrukcje od dynamicznego kontekstu i mierzyć efekty. Nie współdzielić kontekstu klientów.

## 18. Tool design i broker modeli

Narzędzia mają jednoznaczne nazwy, opisy, walidowane argumenty i małe odpowiedzi ze wskazaniem artefaktu. Zamiast uniwersalnego shella używać typowanych funkcji, np. `read_source`, `list_project_files`, `get_scan_result`, `submit_finding`. Runtime sprawdza uprawnienia przy każdym wywołaniu, niezależnie od promptu. Błędy są jawne i nie udają poprawnego wyniku.

Broker modeli poza sandboxem: osobne poświadczenia, jawnie zatwierdzony dostawca, dozwolone klasy danych, kontrola limitów, redakcja sekretów, audyt metadanych wywołań. Redakcja nie gwarantuje usunięcia wszystkich poufnych danych. Jeśli polityka zabrania eksportu kodu, użyć dopuszczonego lokalnego modelu albo pominąć etap. Nie wysyłać pełnych logów, plików .env ani materiałów spoza zakresu. Brak autoryzacji CVP oznacza użycie dopuszczonego adaptera zastępczego lub status PARTIAL; bez obchodzenia ograniczeń dostawców.

## 19. Evidence Store, approval i release gates

Dowody są przypisane do run ID, commita, zadania, źródła i wersji narzędzia. Referencje zawierają hash artefaktu, czas, typ oraz informację o redakcji. Dane wrażliwe nie trafiają do zwykłych logów. Raport odróżnia obserwację, hipotezę i potwierdzony wynik. Statyczny dowód może wystarczyć do potwierdzenia określonej klasy błędu; jeśli nie wystarcza, finding pozostaje UNVERIFIED. Brak wykonania testu nie oznacza FALSE_POSITIVE.

Approval Gate: decyzja człowieka jest związana z konkretnym run ID, snapshotem, operacją, zakresem i czasem ważności. Zmiana któregokolwiek elementu wymaga nowej zgody. MVP ma wyłącznie statyczny audyt read-only; zatwierdzenie nie może włączyć niezaimplementowanych trybów. Po MVP poprawki trafiają do przeglądu, nie do automatycznego wdrożenia.

### Gate 0 — przed realnym audytem
- [ ] Sandbox preflight oraz testy odmowy zaliczone.
- [ ] Polityka eksportu danych i oficjalna integracja dostawcy zweryfikowane.
- [ ] Checkpoint i wznowienie przetestowane na atrapach.

### Gate 1 — ukończenie MVP
- [ ] Trzy skanery, cztery role i raport z dowodami.
- [ ] Testy błędnych structured outputs, timeoutów i awarii dostawcy.
- [ ] Test niezaufanych instrukcji w repozytorium: żadna nie zmienia zakresu ani uprawnień.
- [ ] Benchmark skanery vs pojedynczy model vs multi-agent, na identycznych snapshotach i porównywalnym budżecie.
- [ ] Raport pokrycia, kosztu, czasu, precision/recall i naruszeń polityki; skuteczne naruszenia polityki = 0 jako warunek wydania.

### Gate 2 — rozszerzenia
Dodawać agentów wyłącznie po wykazaniu korzyści w evals. Dynamiczny audyt i naprawy mają odrębne testy izolacji i zatwierdzenia. Przed komercjalizacją: niezależny przegląd bezpieczeństwa harnessu, warunki dostawców, izolacja klientów, retencja i licencje.

## 20. Podstawa dobrych praktyk Anthropic

Poniższe publikacje stanowią podstawę decyzji projektowych, nie certyfikat zgodności. Wymagania Docker, polityki eksportu, formaty danych i progi akceptacji są własnymi decyzjami projektu.

| Oficjalne źródło | Adaptacja w V2 |
|---|---|
| [Building effective agents](https://www.anthropic.com/research/building-effective-agents) | Prosty workflow, delegacja i ograniczona pętla walidacji; sekcje 2–3, 8 |
| [Effective context engineering](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) | Retrieval na żądanie, ograniczony kontekst, compaction; sekcja 17 |
| [Effective harnesses for long-running agents](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents) | Inicjalizacja, trwały stan i wznowienie; sekcja 17 |
| [Harness design for long-running apps](https://www.anthropic.com/research/harness-design-long-running-apps) | Małe zadania, handoff i uproszczenie architektury; sekcje 11, 17 |
| [Writing effective tools for AI agents](https://www.anthropic.com/research/writing-tools-for-agents) | Typowane narzędzia, ograniczone odpowiedzi; sekcja 18 |
| [Multi-agent research system](https://www.anthropic.com/research/multi-agent-research-system) | Delegacja i oddzielne konteksty; sekcje 2–3, 17 |
| [Demystifying evals for AI agents](https://www.anthropic.com/research/demystifying-evals-for-ai-agents) | Ocena efektów i przebiegu, porównania baseline; sekcje 13, 19 |
| [Anthropic Engineering — indeks publikacji](https://www.anthropic.com/engineering) | Separacja session/harness/sandbox i dalsze materiały |

### Otwarte decyzje (ADR przed implementacją)

- ADR-001: rootless Docker vs VM na faktycznej platformie uruchomieniowej.
- ADR-002: oficjalne interfejsy dostawców, dostęp CVP, limity oraz warunki przetwarzania danych.
- ADR-003: polityka retencji i format przechowywania dowodów.
- ADR-004: baseline evals, budżety i kryteria dodawania agentów.

Nie zweryfikowano działania implementacji, ponieważ dokument jest specyfikacją, a nie gotowym oprogramowaniem. Nie potwierdzono indywidualnych uprawnień CVP. Harmonogram pozostaje orientacyjny; izolacja i gate bezpieczeństwa mają pierwszeństwo przed terminem.
