#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { Command } from "commander";
import { parseConfig } from "../core/config.js";

const cli = new Command().name("security-harness");
cli.command("check-config")
  .description("Sprawdź konfigurację profilu mock bez uruchamiania audytu")
  .option("-c, --config <path>", "Plik konfiguracji", "security-harness.yaml")
  .action(({ config }: { config: string }) => {
    try {
      parseConfig(readFileSync(config, "utf8"));
      console.log("Konfiguracja mock poprawna. Izolacja nie została sprawdzona.");
    } catch {
      console.error("Nie można odczytać konfiguracji lub jest ona niezgodna z profilem mock.");
      process.exitCode = 1;
    }
  });
cli.parse();
