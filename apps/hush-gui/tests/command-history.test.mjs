import assert from "node:assert/strict";
import test from "node:test";
import { CommandHistory } from "../src/command-history.ts";

function storage(initial = "[]") {
  let saved = initial;
  return { getItem: () => saved, setItem: (_key, value) => { saved = value; } };
}

test("recalls older/newer commands, clamps at oldest, and restores the unsent draft", () => {
  const history = new CommandHistory(storage());
  assert.equal(history.navigate("previous", "draft"), null);
  history.record("first");
  history.record("second");
  assert.equal(history.navigate("next", "draft"), null);
  assert.equal(history.navigate("previous", "draft"), "second");
  assert.equal(history.navigate("previous", "second"), "first");
  assert.equal(history.navigate("previous", "first"), "first");
  assert.equal(history.navigate("next", "first"), "second");
  assert.equal(history.navigate("next", "second"), "draft");
  assert.equal(history.navigate("next", "draft"), null);
});

test("persists exact commands across restart and resets navigation after sending", () => {
  const store = storage();
  const history = new CommandHistory(store);
  history.record("  app info version  ");
  history.navigate("previous", "old draft");
  history.record("second");
  assert.equal(history.navigate("previous", "new draft"), "second");
  assert.equal(history.navigate("next", "second"), "new draft");
  const reopened = new CommandHistory(store);
  assert.equal(reopened.navigate("previous", ""), "second");
  assert.equal(reopened.navigate("previous", "second"), "  app info version  ");
});

test("keeps only the latest 1000 nonempty commands", () => {
  const store = storage(JSON.stringify([null, 1, "", "  ", "initial"]));
  const history = new CommandHistory(store);
  history.record("  ");
  for (let i = 0; i < 1001; i++) history.record(`command-${i}`);
  const saved = JSON.parse(store.getItem());
  assert.equal(saved.length, 1000);
  assert.equal(saved[0], "command-1");
  assert.equal(saved.at(-1), "command-1000");
  const reopened = new CommandHistory(store);
  assert.equal(reopened.navigate("previous", ""), "command-1000");
});

test("corrupt or unavailable storage does not break in-memory history", () => {
  for (const store of [storage("not json"), storage("{}"), {
    getItem: () => { throw new Error("unavailable"); },
    setItem: () => { throw new Error("full"); },
  }]) {
    const history = new CommandHistory(store);
    assert.equal(history.navigate("previous", "draft"), null);
    history.record("sent");
    assert.equal(history.navigate("previous", "draft"), "sent");
    assert.equal(history.navigate("next", "sent"), "draft");
  }
});
