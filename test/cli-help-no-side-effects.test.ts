/**
 * Regression guard: `phm <cmd> [verb] --help` and `-h` print usage and do nothing else (the full contract is in test/helpers/cli-help-guard.ts).
 * Part 0 of 8.
 */
import { defineHelpGuard } from './helpers/cli-help-guard.js';

defineHelpGuard(0, 8);
