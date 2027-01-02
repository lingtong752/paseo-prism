import test from "node:test";
import assert from "node:assert/strict";
import { backgroundOnlyRow } from "../client/matter/execution-panel-model.ts";

test("background-only rows never mask foreground turns, approvals or board-only activity", () => {
  assert.equal(backgroundOnlyRow("running", false, "running"), true);
  assert.equal(backgroundOnlyRow("running", true, "running"), false);
  assert.equal(backgroundOnlyRow("running", false, "permission"), false);
  assert.equal(backgroundOnlyRow("done", false, "running"), false);
  assert.equal(backgroundOnlyRow("done", false, "done"), false);
});
