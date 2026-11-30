import { hostname } from 'node:os';

/**
 * This machine's default node id: the hostname folded into the node-id
 * alphabet — characters outside [a-zA-Z0-9_.-] become '-', the result caps
 * at 100 characters and keeps the `.local` suffix os.hostname() reports on
 * macOS. `phm node join`, the pool join and `phm node capacity` all apply
 * this one transform, so the id a join advertises, the node a measured
 * capacity document names and the node a route plan prints are the same
 * string and line up with `phm node status`; keeping `.local` also keeps a
 * Mac `Foo.local` and a Linux `Foo` distinct when their documents meet in
 * one route plan. The result can still fail validId (leading
 * non-alphanumeric or empty); callers refuse or fall back rather than
 * inventing an id.
 */
export function hostnameNodeId(host: () => string = hostname): string {
  return host().replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 100);
}
