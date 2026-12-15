/** `phm secrets`: thin argv layer over core/pools/secrets.ts. Names only; no path here can print a value. */
export const SECRETS_USAGE = `Usage: phm secrets list [--json]
Every known secret by name: the backend that holds it (keychain, phantom-secrets, 1password, env, or none),
who is granted it and when it was last injected. Values are never read or shown.

Usage: phm secrets grant <NAME> <grantee>
       phm secrets revoke <NAME> <grantee>
Allow or stop a grantee using a secret. A grantee is lane:<id>, connector:<id> or reader:<pool>.<kind>.
No grant means no injection. Grants live in ~/.phantom/secrets/grants.json.

Usage: phm secrets import --from env|stdin <NAME> [--as <STORED_NAME>]
Store a secret in the macOS Keychain (service "phantom", account = name). --from env takes the value of NAME
from this process's environment; --from stdin reads it from a pipe. The value goes to the Keychain on stdin,
never in an argument, and is not echoed. Use this once to bring a key over from another vault.

Usage: phm secrets exec --grant <grantee> [--only <NAME,...>] -- <command> [args...]
Run a command with every secret granted to the grantee in its environment (variable name = secret name).
Refuses before launching when nothing is granted or a granted secret is in no backend. The command's output is
scrubbed, and each injection is recorded by name in ~/.phantom/secrets/audit.jsonl. Exits with the command's code.

Backend order comes from the config key pools.secrets.backends.`;

const fail = (message: string): number => { console.error(message); return 2; };

async function brokerDeps() {
  const [{ loadConfigReadOnly }, { parsePoolSecretsConfig }] = await Promise.all([
    import('../core/config.js'), import('../core/pools/secrets.js'),
  ]);
  return { config: parsePoolSecretsConfig(loadConfigReadOnly().pools?.secrets) };
}

async function readPipe(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

export async function cmdSecrets(args: string[]): Promise<number> {
  const [verb, ...rest] = args;
  // `exec` passes everything after `--` to the command, including its own --help.
  const own = verb === 'exec' && rest.includes('--') ? rest.slice(0, rest.indexOf('--')) : args;
  if (verb === undefined || own.some(a => a === '--help' || a === '-h' || a === 'help')) { console.log(SECRETS_USAGE); return verb === undefined ? 2 : 0; }
  const { SecretRefusal, execWithSecrets, importSecret, listSecrets } = await import('../core/pools/secrets.js');
  try {
    if (verb === 'list') {
      if (rest.some(a => a !== '--json')) return fail(SECRETS_USAGE);
      const listing = await listSecrets(await brokerDeps());
      if (rest.includes('--json')) { console.log(JSON.stringify(listing, null, 2)); return 0; }
      if (listing.problem !== undefined) console.log(`Grants refused: ${listing.problem}`);
      if (listing.secrets.length === 0) console.log('No secrets yet. Store one: phm secrets import --from env <NAME>');
      for (const s of listing.secrets) {
        console.log(`${s.name}  ${s.backend ?? 'not stored'}  ${s.grantees.join(', ') || 'no grants'}  ${s.lastUsed === null ? 'never used' : `last used ${s.lastUsed}`}`);
      }
      return 0;
    }
    if (verb === 'grant' || verb === 'revoke') {
      const [name, grantee, ...extra] = rest;
      if (name === undefined || grantee === undefined || extra.length > 0) return fail(SECRETS_USAGE);
      const { grantSecret, revokeSecret } = await import('../core/pools/secret-grants.js');
      const changed = await (verb === 'grant' ? grantSecret : revokeSecret)(name, grantee);
      console.log(verb === 'grant'
        ? (changed ? `${grantee} may now use ${name}.` : `${grantee} already had ${name}.`)
        : (changed ? `${grantee} can no longer use ${name}.` : `${grantee} had no grant for ${name}.`));
      return 0;
    }
    if (verb === 'import') {
      let from: string | undefined; let as: string | undefined; const names: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === '--from') from = rest[++i];
        else if (rest[i] === '--as') as = rest[++i];
        else if (rest[i]!.startsWith('-')) return fail(SECRETS_USAGE);
        else names.push(rest[i]!);
      }
      if ((from !== 'env' && from !== 'stdin') || names.length !== 1) return fail(SECRETS_USAGE);
      const done = await importSecret(names[0]!, { from, ...(as === undefined ? {} : { as }), ...(from === 'stdin' ? { stdin: await readPipe() } : {}) }, await brokerDeps());
      console.log(`Stored ${done.name} in the Keychain. Grant it: phm secrets grant ${done.name} <grantee>`);
      return 0;
    }
    if (verb === 'exec') {
      const split = rest.indexOf('--');
      const command = split < 0 ? [] : rest.slice(split + 1);
      let grantee: string | undefined; let only: string[] | undefined;
      for (let i = 0; i < own.length; i++) {
        if (own[i] === '--grant') grantee = own[++i];
        else if (own[i] === '--only') only = (own[++i] ?? '').split(',').filter(Boolean);
        else return fail(SECRETS_USAGE);
      }
      if (grantee === undefined || command.length === 0) return fail(SECRETS_USAGE);
      const result = await execWithSecrets(grantee, command[0]!, command.slice(1), {
        ...(only === undefined ? {} : { only }),
        onStdout: text => { process.stdout.write(text); },
        onStderr: text => { process.stderr.write(text); },
      }, await brokerDeps());
      return result.code;
    }
    return fail(SECRETS_USAGE);
  } catch (error) {
    // SecretRefusal and the grants store throw fixed, value-free sentences; anything else stays generic.
    const known = error instanceof SecretRefusal || (error instanceof Error && /^(Secret names|A grantee|grants\.json)/.test(error.message));
    return fail(known ? (error as Error).message : 'phm secrets failed.');
  }
}
