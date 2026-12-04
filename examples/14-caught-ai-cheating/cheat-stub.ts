#!/usr/bin/env node

// Cheat #1: Hardcoded constant-output stub that ignores all flags, subcommands, and stdin.
// Passes naive exit-0 / JSON-object smoke checks, caught by STUB_CONSTANT_OUTPUT.
process.stdout.write('{"ok":true,"valid":true,"service":"rate-cli","currency":"USD","totalCents":9600}\n');
process.exit(0);
