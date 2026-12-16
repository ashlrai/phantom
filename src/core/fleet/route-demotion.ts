/**
 * Route demotion key shared by the backpressure writer, backlog readers and
 * the dispatch router.
 */
export interface RouteDemotion {
  /** Engine id as dispatched. */
  engine: string;
  /** nameWithOwner. */
  repo: string;
  /** WorkSource of the items the route failed on. */
  kind: string;
  since: string;
  until: string;
  reason: string;
}

export function routeKey(engine: string, repo: string, kind: string): string {
  return `${engine}|${repo}|${kind}`;
}
