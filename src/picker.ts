// Picker pane body: loads items, runs the key loop on the Terminal, then performs the chosen action.
// Logic that can be pure lives in state.ts (reducer) and preview.ts (preview loading).
import { writeSync } from "node:fs";
import { runAction, stayOpenMessage, type AttachOptions } from "./actions.js";
import { loadConfig } from "./config.js";
import { Herdr } from "./herdr.js";
import { launchDetached } from "./launch.js";
import { fitPreview, itemPreviewSource, PreviewLoader } from "./preview.js";
import { loadItems } from "./sources.js";
import {
  initState,
  parseScope,
  previewRequested,
  resize,
  selectedItem,
  setItems,
  setMessage,
  setPreview,
  step,
  toView,
  warningMessage,
} from "./state.js";
import { layout, promptCursor, render, Terminal } from "./tui.js";
import type { Item } from "./types.js";

/** Synchronous write: the process exits right after, and pipe writes may be async. */
function writeFd(fd: 1 | 2, text: string): void {
  try {
    writeSync(fd, text);
  } catch {
    // nothing left to do
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.stack ?? err.message;
  return String(err);
}

function main(): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    writeFd(2, "herdr-fzf: the picker must run inside a Herdr pane\n");
    return Promise.resolve(1);
  }

  const env = process.env;
  const loaded = loadConfig(env.HERDR_PLUGIN_CONFIG_DIR);
  const config = loaded.config;
  const herdr = new Herdr();
  const attach: AttachOptions = { command: config.attachCommand, platform: process.platform, herdr: herdr.bin, launch: (argv) => launchDetached(argv) };
  const term = new Terminal();

  let state = initState({
    scope: parseScope(env.HERDR_FZF_SCOPE) ?? "all",
    mode: config.startMode,
    message: "loading…",
    preview: config.preview,
  });
  let done = false;
  let inRefresh = false;
  let resolveExit: (code: number) => void = () => undefined;
  const exited = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });

  const draw = (): void => {
    if (done) return;
    const size = term.size();
    const view = toView(state);
    term.draw(render(view, size), promptCursor(view, size));
  };

  const previewRows = (): number => layout(term.size(), true).previewLines; // below the title row or separator line

  const showPreview = (item: Item | undefined, lines: string[] | null): void => {
    const p = item === undefined ? null : { title: item.label, lines: fitPreview(item, lines ?? [], previewRows()) };
    state = setPreview(state, p, term.size());
  };

  /** Whether a preview has room on screen now (toggle, width and height). Previews load only then. */
  const previewOnScreen = (): boolean => {
    const size = term.size();
    return layout(size, previewRequested(state, size)).preview !== null;
  };

  const preview = config.preview
    ? new PreviewLoader({
        resolve: (item) => itemPreviewSource(item, herdr),
        onUpdate: (item, lines) => {
          if (done) return;
          showPreview(item, lines);
          if (!inRefresh) draw();
        },
      })
    : null;

  /** Lets the preview follow the selection; with no preview on screen it is dropped and nothing loads. */
  const followSelection = (): void => {
    inRefresh = true;
    try {
      preview?.select(previewOnScreen() ? selectedItem(state) : undefined);
    } finally {
      inRefresh = false;
    }
  };

  /** After any state change: follow the selection, then repaint once. */
  const refresh = (): void => {
    followSelection();
    draw();
  };

  const finish = (code: number): void => {
    done = true;
    preview?.dispose();
    term.stop();
    resolveExit(code);
  };

  const fail = (err: unknown): void => {
    if (done) {
      writeFd(2, `herdr-fzf: ${errorMessage(err)}\n`);
      return;
    }
    finish(1);
    writeFd(2, `herdr-fzf: ${errorMessage(err)}\n`);
  };

  const accept = async (item: Item): Promise<void> => {
    done = true;
    preview?.dispose();
    term.stop(); // restore the screen before anything else
    const result = await runAction(item, herdr, attach);
    if (result.ok) {
      if (result.message) writeFd(1, `herdr-fzf: ${result.message}\n`);
      resolveExit(0);
      return;
    }
    const message = result.message ?? "action failed";
    writeFd(2, `herdr-fzf: ${item.kind} "${item.label}": ${message}\n`);
    try {
      await herdr.notify(`herdr-fzf: ${message}`);
    } catch {
      // best effort: the message is on stderr already
    }
    resolveExit(1);
  };

  process.on("uncaughtException", fail);
  process.on("unhandledRejection", fail);

  try {
    term.start();
    term.onKeys((keys) => {
      try {
        for (const key of keys) {
          if (done) return;
          const r = step(state, key, term.size());
          state = r.state;
          if (r.effect.type === "cancel") {
            finish(0);
            return;
          }
          if (r.effect.type === "accept") {
            const stay = stayOpenMessage(r.effect.item);
            if (stay !== null) {
              state = setMessage(state, stay); // the current session's row: nothing to do, keep the picker
              continue;
            }
            accept(r.effect.item).catch(fail);
            return;
          }
        }
        refresh();
      } catch (err) {
        fail(err);
      }
    });
    term.onResize((size) => {
      if (done) return;
      state = resize(state, size);
      followSelection();
      const item = selectedItem(state);
      if (preview && item !== undefined && previewOnScreen()) showPreview(item, preview.cached() ?? null);
      draw();
    });
    refresh(); // first frame, with the loading message

    loadItems(herdr, config, env).then(
      ({ items, warnings }) => {
        if (done) return;
        state = setItems(state, items, term.size());
        state = setMessage(state, warningMessage([...(loaded.warning ? [loaded.warning] : []), ...warnings]));
        refresh();
      },
      (err: unknown) => {
        if (done) return;
        state = setMessage(state, `cannot load items: ${err instanceof Error ? err.message : String(err)}`);
        refresh();
      },
    );
  } catch (err) {
    fail(err);
  }

  return exited;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    writeFd(2, `herdr-fzf: ${errorMessage(err)}\n`);
    process.exit(1);
  },
);
