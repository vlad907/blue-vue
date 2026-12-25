import { test } from "node:test";
import assert from "node:assert/strict";
import { DeviceManager } from "../../src/engine/device-manager.ts";
import { BUILTIN_PROFILES, ProfileLibrary } from "../../src/engine/profiles.ts";
import { EngineSceneRunner, heldScene } from "../../src/engine/scenes.ts";
import { SiteSchema } from "../../src/engine/site.ts";
import { StateStore } from "../../src/state.ts";

const tv = (id: string) => ({ id, name: id, profile: "tcl-roku-tv", settings: { host: "10.0.0.1" } });
const site = SiteSchema.parse({
  devices: [tv("p1"), tv("p2"), tv("other"), { id: "atlas", name: "Sound", profile: "atlas-atmosphere", settings: { host: "10.0.0.2", zones: [{ index: 0, name: "Bar" }], sources: [{ index: 0, name: "TV" }, { index: 1, name: "Music" }] } }],
  groups: [{ id: "wall", name: "Wall", kind: "wall", devices: ["p1", "p2"], staggerMs: 0 }],
  scenes: [
    { id: "open", name: "Open", steps: [
      { type: "command", group: "wall", command: "power_on" },
      { type: "command", device: "atlas", command: "set_source", params: { zone: 0, source: 0 } },
      { type: "command", device: "atlas", command: "set_gain", params: { zone: 0, db: -20 } },
    ] },
    { id: "close", name: "Close", steps: [{ type: "command", group: "wall", command: "power_off" }] },
    { id: "swap", name: "Swap", steps: [{ type: "command", device: "p1", command: "power_off" }, { type: "command", device: "p2", command: "power_on" }] },
    { id: "music", name: "Music", steps: [{ type: "command", device: "atlas", command: "set_source", params: { zone: 0, source: 1 } }] },
  ],
});

test("a scene shows as on until somebody changes what it set", async () => {
  const state = new StateStore();
  const manager = new DeviceManager(new ProfileLibrary(BUILTIN_PROFILES, "no-custom-profiles").load(), state, { simulate: true, timing: { inputAfterOnMs: 0, inputAgainMs: 0 } });
  const scenes = new EngineSceneRunner(() => site, manager, state);
  const on = () => state.state.activeScene;
  manager.apply(site);
  try {
    assert.deepEqual((await scenes.run("open")).errors, []);
    assert.equal(on(), "open");

    // These leave the venue as the scene set it.
    await manager.execute("atlas", "set_gain", { zone: 0, db: -30 });
    await manager.execute("atlas", "set_mute", { zone: 0, mute: true });
    await manager.groupCapability("wall", "power", "on");
    await manager.execute("atlas", "set_source", { zone: "0", source: "0" });
    await manager.execute("other", "power_off");
    await assert.rejects(manager.execute("p1", "explode"));
    assert.equal(on(), "open");

    await manager.execute("atlas", "set_source", { zone: 0, source: 1 });
    assert.equal(on(), undefined);

    await scenes.run("open");
    await manager.allWalls("off");
    assert.equal(on(), undefined);

    // One scene takes over from another, and none shows as on while it runs.
    await scenes.run("open");
    const closing = scenes.run("close");
    assert.equal(on(), undefined);
    await closing;
    assert.equal(on(), "close");
  } finally {
    manager.stopAll();
  }
});

test("a scene that only turns things off has to be held, unless the admin says otherwise", () => {
  const profiles = new ProfileLibrary(BUILTIN_PROFILES, "no-custom-profiles").load();
  const held = (id: string, hold?: boolean) => heldScene({ ...site.scenes.find((s) => s.id === id)!, hold }, site, profiles);
  assert.deepEqual(["open", "close", "swap", "music"].map((id) => held(id)), [false, true, false, false]);
  assert.equal(held("close", false), false);
  assert.equal(held("open", true), true);
});
