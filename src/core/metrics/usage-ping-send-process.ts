/** Package-owned detached usage-ping sender. Spawned, never an entrypoint. */
import { usagePingSendMain } from './usage-ping.js';

// Reachable two ways: the compiled tree spawns this file directly by path, and
// a bundled single-file binary re-enters itself on --_usage-ping-send (the CLI
// imports this module). The payload and state path arrive through the
// environment, never argv. Exit code is all the parent could observe, and it
// has already gone — failures stay silent and retry at the parent's bound.
process.exitCode = await usagePingSendMain();
