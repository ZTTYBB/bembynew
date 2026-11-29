import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_INTERFACE_MODE, INTERFACE_MODE_KEY, readInterfaceMode } from "../src/composables/useInterfaceMode.ts";

const storageOf = (value) => ({ getItem: (key) => (key === INTERFACE_MODE_KEY ? value : null) });

test("the new workbench interface is the default for a first-time visitor", () => {
  assert.equal(DEFAULT_INTERFACE_MODE, "workbench");
  assert.equal(readInterfaceMode(storageOf(null)), "workbench");
  assert.equal(readInterfaceMode({ getItem: () => "" }), "workbench");
});

test("an explicit classic choice is remembered", () => {
  assert.equal(readInterfaceMode(storageOf("classic")), "classic");
  assert.equal(readInterfaceMode(storageOf("workbench")), "workbench");
});

test("unknown or unreadable storage falls back to the default instead of throwing", () => {
  assert.equal(readInterfaceMode(storageOf("dark")), "workbench");
  assert.equal(readInterfaceMode({ getItem: () => { throw new Error("blocked"); } }), "workbench");
});
