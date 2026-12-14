/**
 * The typed --json failure envelope every `phm queue` verb shares: the same
 * {schemaVersion, command, error:{code,message,fix}} shape the node, org,
 * fleet and capacity verbs print, so a --json consumer reads one contract for
 * every failure instead of each verb's ad-hoc {"error": ...} object — or, for
 * report/supply/autofill, no JSON answer at all. Text mode is unchanged: the
 * same message goes to stderr and the same exit code returns. `code` is
 * 'usage' for the exit-2 argument refusals and 'error' for the exit-1
 * operational failures, matching the exit the verb already used; pass `exit`
 * only when a verb's own code differs from that pairing. `readOnly` marks the
 * verbs that only read fleet state — the same marker the fleet read reports
 * carry; a verb that can write (--apply, --gate, job ops) omits it.
 *
 * `phm queue top|lane|drop` route their steer refusals through here too, but
 * carry the QueueSteerCode ('job-not-found', 'lane-closed', 'queue-missing',
 * 'queue-busy', 'queue-too-large') as error.code — the same refusal vocabulary
 * the queue-order API reports as its reason — instead of the generic 'error'.
 */
export interface QueueFailure {
  /** The subcommand name the envelope reports ('stuck', 'supply', 'add', ...);
   * 'queue' for a refusal that never named a verb. */
  command: string;
  /** 'usage' for the exit-2 argument refusals, 'error' for unclassified
   * operational failures, or the verb's own typed refusal code (the queue
   * steering verbs pass their QueueSteerCode through). */
  code: string;
  /** stderr text in plain mode and error.message under --json — for usage
   * refusals this is the usage block itself, the supplyUsageFail precedent. */
  message: string;
  /** Defaults to `Run: phm queue <command> --help` ('phm queue --help' for
   * command 'queue'); pass the pointer that prints real help for verbs whose
   * own --help spelling is not a clean exit-0 (stuck, stats, report). */
  fix?: string;
  readOnly?: boolean;
  /** Defaults to 2 for 'usage', 1 for 'error' — pass to preserve a verb's own code. */
  exit?: number;
}

export function queueFail(json: boolean, failure: QueueFailure): number {
  const exit = failure.exit ?? (failure.code === 'usage' ? 2 : 1);
  if (json) {
    console.log(JSON.stringify({ schemaVersion: 1, command: failure.command,
      ...(failure.readOnly ? { readOnly: true } : {}),
      error: { code: failure.code, message: failure.message,
        fix: failure.fix ?? `Run: phm queue ${failure.command === 'queue' ? '' : `${failure.command} `}--help` } }));
  } else console.error(failure.message);
  return exit;
}
