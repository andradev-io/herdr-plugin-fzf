// Starts a program detached from the picker (used to open a terminal tab on another session).
// Thin I/O edge: the argv comes from actions.ts `attachArgv`; no shell is ever involved.
import { spawn } from "node:child_process";

/**
 * The environment for the launched program: the picker's own, minus `HERDR_*` variables, so a
 * new terminal does not inherit the pane, socket and session of the popup it was started from.
 */
export function launchEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (!k.toUpperCase().startsWith("HERDR_")) out[k] = v;
  }
  return out;
}

/**
 * Spawns `argv[0]` with the rest as arguments, detached and unreferenced, so it outlives the
 * picker. Resolves once the process has started; rejects on the `error` event (for example
 * `spawn wt.exe ENOENT` when the program is not installed). Never throws synchronously.
 */
export function launchDetached(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  return new Promise((resolve, reject) => {
    const [cmd, ...args] = argv;
    if (cmd === undefined || cmd === "") {
      reject(new Error("empty command"));
      return;
    }
    let settled = false;
    try {
      const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: false, shell: false, env: launchEnv(env) });
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
      child.once("spawn", () => {
        if (settled) return;
        settled = true;
        child.unref();
        resolve();
      });
    } catch (err) {
      settled = true;
      reject(err);
    }
  });
}
