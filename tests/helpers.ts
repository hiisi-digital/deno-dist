/**
 * Helpers shared by the suites here.
 *
 * `copyTree` existed five times and no two copies were byte-identical. Four
 * differed only in variable names and brace style; the fifth skipped a `target`
 * directory and the other four did not. That is the divergence worth naming:
 * `target` is where builds land, so copying it into a fixture carries one run's
 * output into the next run's expectations. It is an option here rather than the
 * default, because changing what four suites copy is not something to do while
 * merely removing duplication.
 *
 * @module
 */

import { join } from "@std/path";

/** What running a command produced. */
export interface Ran {
  readonly ok: boolean;
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run a command and collect everything it produced. */
export async function run(
  cmd: string,
  args: readonly string[],
  cwd?: string,
): Promise<Ran> {
  const { success, code, stdout, stderr } = await new Deno.Command(cmd, {
    args: [...args],
    ...(cwd === undefined ? {} : { cwd }),
    stdout: "piped",
    stderr: "piped",
  }).output();
  const decoder = new TextDecoder();
  return {
    ok: success,
    code,
    stdout: decoder.decode(stdout),
    stderr: decoder.decode(stderr),
  };
}

/**
 * Copy a directory tree.
 *
 * @param skip Directory names not to descend into, such as `target`.
 */
export async function copyTree(
  from: string,
  to: string,
  skip: readonly string[] = [],
): Promise<void> {
  await Deno.mkdir(to, { recursive: true });
  for await (const entry of Deno.readDir(from)) {
    const source = join(from, entry.name);
    const destination = join(to, entry.name);
    if (entry.isDirectory) {
      if (skip.includes(entry.name)) continue;
      await copyTree(source, destination, skip);
    } else {
      await Deno.copyFile(source, destination);
    }
  }
}
