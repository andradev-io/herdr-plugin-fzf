import { test } from "node:test";
import assert from "node:assert/strict";
import { launchDetached, launchEnv } from "./launch.js";

// No real program is started here: launchDetached is exercised by hand (see the report / README).

test("launchEnv drops HERDR_* variables and keeps the rest", () => {
  const env = { PATH: "/usr/bin", HERDR_SOCKET_PATH: "s", HERDR_PANE_ID: "w1:p1", herdr_session: "x", HOME: "/home/u", XHERDR_KEEP: "1" };
  assert.deepEqual(launchEnv(env), { PATH: "/usr/bin", HOME: "/home/u", XHERDR_KEEP: "1" });
});

test("launchDetached rejects an empty argv instead of throwing", async () => {
  await assert.rejects(launchDetached([]), /empty command/);
  await assert.rejects(launchDetached([""]), /empty command/);
});
