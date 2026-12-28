import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer, type Socket } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { identityStore, resetIdentity } from "../../agent/src/transports/androidtv/cert.ts";
import { finishPairing, startPairing } from "../../agent/src/transports/androidtv/remote.ts";
import { appleTvStore, helper as appleTvHelper, pairAppleTv, scanAppleTvs } from "../../agent/src/transports/appletv/helper.ts";
import { FakeTv } from "../../agent/test/fake-android-tv.ts";
import { FakeFireTv } from "../../agent/test/fake-adb-device.ts";
import { AdbClient, adbTiming, resetAdbKey } from "../../agent/src/transports/adb/client.ts";
import { DeviceManager, type PowerOnTiming } from "../../src/engine/device-manager.ts";
import { ProfileLibrary } from "../../src/engine/profiles.ts";
import { EngineSceneRunner } from "../../src/engine/scenes.ts";
import { SiteSchema, checkSite, type Site } from "../../src/engine/site.ts";
import { StateStore } from "../../src/state.ts";

const BUILTIN = join(import.meta.dirname, "../../profiles/builtin");
const PRONTO = (n: number) => `0000 006D 0000 0002 0155 00AA 0015 ${n.toString(16).padStart(4, "0")}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await sleep(10);
  }
}

function setup(customProfiles: Record<string, unknown>[] = [], simulate = false, timing?: Partial<PowerOnTiming>) {
  const custom = mkdtempSync(join(tmpdir(), "bv-profiles-"));
  const lib = new ProfileLibrary(BUILTIN, custom).load();
  for (const p of customProfiles) assert.deepEqual(lib.saveCustom(p), []);
  const state = new StateStore();
  const manager = new DeviceManager(lib, state, { simulate, timing });
  return { lib, state, manager, cleanup: () => { manager.stopAll(); rmSync(custom, { recursive: true, force: true }); } };
}

const site = (input: unknown): Site => {
  const s = SiteSchema.parse(input);
  assert.deepEqual(checkSite(s), []);
  return s;
};

test("Atlas profile: subscribes per zone, sends JSON-RPC sets, applies pushed updates", async () => {
  const lines: string[] = [];
  let client: Socket | undefined;
  const dsp = createTcpServer((sock) => {
    client = sock;
    let buf = "";
    sock.on("data", (d) => {
      buf += d;
      for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) lines.push(buf.slice(0, i));
    });
  });
  await new Promise<void>((r) => dsp.listen(0, "127.0.0.1", r));
  const { manager, state, cleanup } = setup();
  try {
    manager.apply(site({
      devices: [{
        id: "dsp", name: "DSP", profile: "atlas-atmosphere",
        settings: { host: "127.0.0.1", port: (dsp.address() as { port: number }).port, zones: [{ index: 0, name: "Main" }, { index: 1, name: "Bar" }] },
      }],
    }));
    await until(() => lines.length >= 6);
    assert.deepEqual(lines.slice(0, 6).map((l) => JSON.parse(l).params.param), ["ZoneGain_0", "ZoneMute_0", "ZoneSource_0", "ZoneGain_1", "ZoneMute_1", "ZoneSource_1"]);

    await manager.execute("dsp", "set_gain", { zone: 1, db: -22 });
    await manager.execute("dsp", "set_mute", { zone: 0, mute: true });
    assert.deepEqual(JSON.parse(lines[6]), { jsonrpc: "2.0", method: "set", params: { param: "ZoneGain_1", val: -22 } });
    assert.deepEqual(JSON.parse(lines[7]).params, { param: "ZoneMute_0", val: 1 });
    assert.equal(state.state.devices.dsp.state["zones.1.gain"], -22);

    client!.write('{"jsonrpc":"2.0","method":"update","params":[{"param":"ZoneGain_0","val":-35},{"param":"ZoneMute_0","val":0}]}\n');
    await until(() => state.state.devices.dsp.state["zones.0.gain"] === -35);
    assert.equal(state.state.devices.dsp.state["zones.0.mute"], false);
    assert.equal(state.state.devices.dsp.online, true);

    // Mute reported with a decimal point still reads as muted, so the next press unmutes.
    client!.write('{"jsonrpc":"2.0","method":"update","params":[{"param":"ZoneMute_0","val":1.0}]}\n');
    await until(() => state.state.devices.dsp.state["zones.0.mute"] === true);
    client!.write('{"jsonrpc":"2.0","method":"update","params":[{"param":"ZoneMute_0","val":0.0}]}\n');
    await until(() => state.state.devices.dsp.state["zones.0.mute"] === false);

    await assert.rejects(manager.execute("dsp", "set_gain", { zone: 0, db: 6 }), /between -80 and 0/);
  } finally {
    cleanup();
    dsp.close();
  }
});

test("Roku TV profile: discrete keypresses, polled power, model and app on screen", async () => {
  const hits: string[] = [];
  let mode = "DisplayOff";
  const tv = createHttpServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    if (req.url === "/keypress/PowerOn") mode = "PowerOn";
    if (req.url === "/query/active-app") return res.end(`<active-app><app id="12" type="appl" version="5.0">Netflix</app></active-app>`);
    res.end(req.url === "/query/device-info" ? `<device-info><model-name>55S455</model-name><power-mode>${mode}</power-mode><network-type>ethernet</network-type></device-info>` : "");
  });
  await new Promise<void>((r) => tv.listen(0, "127.0.0.1", r));
  const { manager, state, cleanup } = setup();
  try {
    manager.apply(site({ devices: [{ id: "tv", name: "TV", profile: "tcl-roku-tv", settings: { host: "127.0.0.1", port: (tv.address() as { port: number }).port } }] }));
    await until(() => state.state.devices.tv.state.model === "55S455" && state.state.devices.tv.state.app === "Netflix");
    assert.equal(state.state.devices.tv.state.power, "off");
    assert.equal(state.state.devices.tv.online, true);

    await manager.capability("tv", "power", "on");
    await manager.execute("tv", "input", { input: "hdmi2" });
    await manager.execute("tv", "launch", { app: "837" });
    assert.deepEqual(hits.filter((h) => h.startsWith("POST")), ["POST /keypress/PowerOn", "POST /keypress/InputHDMI2", "POST /launch/837"]);
    assert.equal(state.state.devices.tv.state.power, "on");
    assert.equal(state.state.devices.tv.state.input, "hdmi2");
    await assert.rejects(manager.execute("tv", "input", { input: "vga" }), /must be one of/);
  } finally {
    cleanup();
    tv.close();
  }
});

test("Xfinity profile extended with learned codes tunes digit by digit over the iTach", async () => {
  const sent: string[] = [];
  const itach = createTcpServer((sock) =>
    sock.on("data", (d) => {
      for (const cmd of d.toString().split("\r").filter(Boolean)) {
        sent.push(cmd);
        const [, addr, id] = cmd.split(",");
        sock.write(`completeir,${addr},${id}\r`);
      }
    }),
  );
  await new Promise<void>((r) => itach.listen(0, "127.0.0.1", r));
  const codes: Record<string, string> = { KEY_OK: PRONTO(100) };
  for (let d = 0; d <= 9; d++) codes[`KEY_${d}`] = PRONTO(d + 1);
  const { manager, state, cleanup } = setup([{ id: "xfinity-site", name: "Xfinity (our codes)", extends: "xfinity-ir", irCodes: codes }]);
  try {
    manager.apply(site({
      devices: [{
        id: "box1", name: "Box 1", profile: "xfinity-site",
        settings: { irHost: "127.0.0.1", irPort: 2, irTcpPort: (itach.address() as { port: number }).port, digitDelayMs: 0 },
      }],
    }));
    await manager.capability("box1", "tuner", "tune", 25);
    // Last pulse identifies the code: KEY_2 -> 3, KEY_5 -> 6, KEY_OK -> 100.
    assert.deepEqual(sent.map((c) => [c.split(",")[1], Number(c.split(",").at(-1))]), [["1:2", 3], ["1:2", 6], ["1:2", 100]]);
    assert.equal(state.state.devices.box1.state.channel, "25");

    await assert.rejects(manager.execute("box1", "key", { key: "KEY_RECORD" }), /No IR code "KEY_RECORD"/);
  } finally {
    cleanup();
    itach.close();
  }
});

test("hot reload restarts only changed devices; groups, capabilities and scenes work in simulation", async () => {
  const { manager, state, cleanup } = setup([], true);
  try {
    const panels = ["p1", "p2", "p3"].map((id) => ({ id, name: id.toUpperCase(), profile: "tcl-roku-tv", settings: { host: `10.0.0.${id.slice(1)}` } }));
    const base = {
      devices: panels,
      groups: [{ id: "wall", name: "Wall", kind: "wall", devices: ["p1", "p2", "p3"], staggerMs: 0 }],
      scenes: [{
        id: "open", name: "Open", steps: [
          { type: "command", group: "wall", command: "power_on" },
          { type: "waitFor", device: "p3", state: "power", equals: "on", timeoutMs: 500 },
          { type: "command", device: "p1", command: "input", params: { input: "hdmi4" } },
          { type: "command", device: "p2", command: "explode" },
        ],
      }],
    };
    let current = site(base);
    manager.apply(current);
    const p1 = manager.runtime("p1");

    const result = await new EngineSceneRunner(() => current, manager, state).run("open");
    assert.equal(result.ok, false);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0], /step 4 .*no command "explode"/);
    assert.deepEqual(["p1", "p2", "p3"].map((id) => state.state.devices[id].state.power), ["on", "on", "on"]);

    // Rename p2 only: p1's runtime must survive the reload.
    current = site({ ...base, devices: [panels[0], { ...panels[1], name: "Renamed" }, panels[2]] });
    manager.apply(current);
    assert.equal(manager.runtime("p1"), p1);
    assert.equal(state.state.devices.p2.name, "Renamed");

    // Removing a device stops it and drops its state.
    current = site({ ...base, devices: panels.slice(0, 2), groups: [], scenes: [] });
    manager.apply(current);
    assert.equal(state.state.devices.p3, undefined);
    assert.throws(() => manager.runtime("p3"), /Unknown device/);
    assert.deepEqual(manager.withCapability("power").sort(), ["p1", "p2"]);
  } finally {
    cleanup();
  }
});

test("TCL Google TV remote profile: pairs, reads power from the TV, presses POWER only when needed", async () => {
  identityStore.dir = mkdtempSync(join(tmpdir(), "bv-atv-"));
  resetIdentity();
  const tv = new FakeTv();
  await tv.start();
  const { manager, state, cleanup } = setup();
  try {
    await startPairing("127.0.0.1", tv.pairingPort);
    await finishPairing("127.0.0.1", tv.code);
    manager.apply(site({ devices: [{ id: "tv", name: "TV", profile: "tcl-google-tv-remote", settings: { host: "127.0.0.1", port: tv.remotePort } }] }));
    await until(() => state.state.devices.tv.state.power === "off", 5000);
    assert.equal(state.state.devices.tv.state.model, "98QM7L");
    assert.equal(state.state.devices.tv.online, true);

    await manager.capability("tv", "power", "on");
    assert.equal(state.state.devices.tv.state.power, "on");
    await manager.capability("tv", "power", "on"); // already on: nothing pressed
    await manager.execute("tv", "input", { input: "hdmi1" });
    await manager.execute("tv", "home");
    await until(() => tv.keys.length === 3);
    assert.deepEqual(tv.keys, [26, 243, 3]);
    assert.equal(state.state.devices.tv.state.input, "hdmi1");
    await manager.capability("tv", "power", "off");
    assert.equal(state.state.devices.tv.state.power, "off");
  } finally {
    cleanup();
    tv.stop();
  }
});

test("Fire TV profile over built-in ADB: asks to be allowed once, discrete power, reads what's on screen", async () => {
  identityStore.dir = mkdtempSync(join(tmpdir(), "bv-adb-"));
  resetAdbKey();
  const tv = await new FakeFireTv().start();
  const { manager, state, cleanup } = setup();
  try {
    manager.apply(site({ devices: [{ id: "tv", name: "TV", profile: "fire-tv", settings: { host: "127.0.0.1", port: tv.port } }] }));
    await until(() => state.state.devices.tv.state.model === "AFTKRT", 5000);
    assert.equal(tv.prompts, 1);
    assert.equal(state.state.devices.tv.state.power, "off");
    assert.equal(state.state.devices.tv.state.app, "com.amazon.tv.launcher");
    assert.equal(state.state.devices.tv.online, true);

    await manager.capability("tv", "power", "on");
    await manager.execute("tv", "input", { input: "hdmi3" });
    await manager.execute("tv", "launch", { app: "com.netflix.ninja" });
    assert.equal(tv.awake, true);
    // Leaves out the polls and the MAC lookup for wake-on-LAN.
    assert.deepEqual(tv.commands.filter((c) => !c.startsWith("dumpsys") && !c.startsWith("for i in eth0")), [
      "input keyevent KEYCODE_WAKEUP",
      "input keyevent KEYCODE_TV_INPUT_HDMI_3",
      "monkey -p com.netflix.ninja -c android.intent.category.LAUNCHER 1",
    ]);
    assert.equal(state.state.devices.tv.state.input, "hdmi3");
    await manager.capability("tv", "power", "off");
    assert.equal(tv.awake, false);
    assert.equal(state.state.devices.tv.state.power, "off");
  } finally {
    cleanup();
    tv.stop();
  }
});

test("a Fire TV whose Allow debugging prompt was missed is asked again", async () => {
  identityStore.dir = mkdtempSync(join(tmpdir(), "bv-adb-"));
  resetAdbKey();
  const tv = await new FakeFireTv().start();
  tv.allow = "wait"; // nobody is at the TV: the prompt goes unanswered
  const before = adbTiming.askAgainMs;
  adbTiming.askAgainMs = 1500;
  const client = new AdbClient("127.0.0.1", tv.port);
  try {
    await assert.rejects(client.connect(1000), /Allow debugging/);
    assert.equal(tv.prompts, 1);
    await until(() => client.state === "disconnected", 4000); // it hangs up instead of waiting for ever
    tv.allow = "yes"; // now someone is there
    await client.connect(2000);
    assert.equal(tv.prompts, 2);
    assert.match(await client.shell("echo model=$(getprop ro.product.model)"), /AFTKRT/);
  } finally {
    adbTiming.askAgainMs = before;
    client.close();
    tv.stop();
  }
});

test("turning a wall on wakes a TV that keeps dropping its connection, then selects the wall's input", async () => {
  identityStore.dir = mkdtempSync(join(tmpdir(), "bv-adb-"));
  resetAdbKey();
  const tv = await new FakeFireTv().start();
  const { manager, state, cleanup } = setup([], false, { powerOnRetryMs: 300, inputAfterOnMs: 50, inputAgainMs: 50 });
  try {
    manager.apply(site({
      devices: [{ id: "tv", name: "TV", profile: "fire-tv", settings: { host: "127.0.0.1", port: tv.port } }],
      groups: [{ id: "bar", name: "Bar", kind: "wall", devices: ["tv"], powerOnInput: "hdmi2" }],
    }));
    await until(() => state.state.devices.tv.state.model === "AFTKRT", 5000);
    tv.dropNext = 2; // asleep: the TV hangs up on the next two tries
    await manager.groupCapability("bar", "power", "on");
    assert.equal(tv.awake, true);
    await until(() => tv.commands.filter((c) => c.includes("HDMI")).length === 2);
    assert.deepEqual(tv.commands.filter((c) => c.startsWith("input")), [
      "input keyevent KEYCODE_WAKEUP",
      "input keyevent KEYCODE_TV_INPUT_HDMI_2",
      "input keyevent KEYCODE_TV_INPUT_HDMI_2",
    ]);
    assert.equal(state.state.devices.tv.state.input, "hdmi2");
    // A TV's own setting wins over its wall's.
    manager.apply(site({
      devices: [{ id: "tv", name: "TV", profile: "fire-tv", settings: { host: "127.0.0.1", port: tv.port, powerOnInput: "hdmi4" } }],
      groups: [{ id: "bar", name: "Bar", kind: "wall", devices: ["tv"], powerOnInput: "hdmi2" }],
    }));
    assert.equal(manager.powerOnInput("tv"), "hdmi4");
  } finally {
    cleanup();
    tv.stop();
  }
});

test("a TV that isn't answering is still tried in the background and turned on when it does; off cancels that", async () => {
  identityStore.dir = mkdtempSync(join(tmpdir(), "bv-adb-"));
  resetAdbKey();
  const tv = await new FakeFireTv().start();
  const { manager, state, cleanup } = setup([], false, { powerOnTries: 2, powerOnRetryMs: 50, powerOnKeepMs: 60_000, powerOnKeepEveryMs: 100, inputAfterOnMs: 20, inputAgainMs: 20 });
  try {
    manager.apply(site({ devices: [{ id: "tv", name: "TV", profile: "fire-tv", settings: { host: "127.0.0.1", port: tv.port, powerOnInput: "hdmi1" } }] }));
    await until(() => state.state.devices.tv.state.model === "AFTKRT", 5000);

    // Off the network for the first five tries: a plain "power_on" command (as a scene sends it) says so, and keeps going.
    tv.dropNext = 5;
    await assert.rejects(manager.execute("tv", "power_on"), /keeps trying/);
    assert.equal(tv.awake, false);
    await until(() => tv.awake, 5000);
    await until(() => tv.commands.some((c) => c.includes("HDMI_1")), 5000); // and its input follows

    // Turned off while still being tried: it must not come on later by itself.
    await manager.capability("tv", "power", "off");
    tv.dropNext = 1000;
    await assert.rejects(manager.capability("tv", "power", "on"), /keeps trying/);
    await manager.capability("tv", "power", "off").catch(() => {}); // the TV hangs up on this too
    tv.dropNext = 0;
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(tv.awake, false);
  } finally {
    cleanup();
    tv.stop();
  }
});

test("a TV comes back on the input it was left on, also after the server restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bv-inputs-"));
  const inputsFile = join(dir, "data", "last-inputs.json");
  const lib = new ProfileLibrary(BUILTIN, join(dir, "profiles")).load();
  const start = () => {
    const state = new StateStore();
    return { state, manager: new DeviceManager(lib, state, { simulate: true, timing: { inputAfterOnMs: 20, inputAgainMs: 20 }, inputsFile }) };
  };
  const venue = (ids: string[]) => site({
    devices: ids.map((id) => ({ id, name: id, profile: "tcl-roku-tv", settings: { host: "10.0.0.1" } })),
    groups: [{ id: "bar", name: "Bar", kind: "wall", devices: ids, staggerMs: 0, powerOnInput: "hdmi1" }],
  });
  let { state, manager } = start();
  try {
    manager.apply(venue(["tv1", "tv2", "tv3"]));
    const input = (id: string) => state.state.devices[id].state.input;
    // Staff put two TVs on other inputs: one from its own card, one through the capability.
    await manager.execute("tv1", "input", { input: "hdmi3" });
    await manager.capability("tv2", "source", "select", "hdmi2");
    assert.equal(manager.lastInput("tv1")!.input, "hdmi3");
    assert.ok(Date.parse(manager.lastInput("tv1")!.at) > Date.now() - 5000);
    assert.equal(manager.lastInput("tv3"), undefined);

    await manager.groupCapability("bar", "power", "off");
    const sent = (id: string) => manager.runtime(id).log.filter((e) => e.dir === "tx" && e.text.includes("InputHDMI")).map((e) => /InputHDMI\d/.exec(e.text)![0]);
    const before = sent("tv1").length;
    await manager.groupCapability("bar", "power", "on");
    await until(() => sent("tv1").length === before + 2 && sent("tv3").length === 2);
    // Each TV is sent its own input again (twice: a TV that's still waking can miss the first).
    assert.deepEqual(sent("tv1").slice(before), ["InputHDMI3", "InputHDMI3"]);
    assert.deepEqual(sent("tv2").slice(-2), ["InputHDMI2", "InputHDMI2"]);
    assert.deepEqual(sent("tv3"), ["InputHDMI1", "InputHDMI1"]);
    assert.deepEqual([input("tv1"), input("tv2"), input("tv3")], ["hdmi3", "hdmi2", "hdmi1"]);
    // tv3 only got its wall's default, which isn't remembered, so it follows a new default.
    assert.equal(manager.lastInput("tv3"), undefined);
    manager.apply({ ...venue(["tv1", "tv2", "tv3"]), groups: [{ id: "bar", name: "Bar", kind: "wall", devices: ["tv1", "tv2", "tv3"], staggerMs: 0, powerOnInput: "hdmi4" }] } as Site);
    assert.deepEqual(["tv1", "tv2", "tv3"].map((id) => manager.powerOnInput(id)), ["hdmi3", "hdmi2", "hdmi4"]);
    manager.stopAll();

    // The server restarts: the inputs are still known, shown on the panel and used at power-on.
    ({ state, manager } = start());
    manager.apply(venue(["tv1", "tv2", "tv3"]));
    assert.deepEqual([state.state.devices.tv1.state.input, state.state.devices.tv2.state.input], ["hdmi3", "hdmi2"]);
    await manager.capability("tv1", "power", "on");
    assert.equal(state.state.devices.tv1.state.input, "hdmi3");

    // A removed TV is forgotten, so a new device with its id doesn't inherit the input.
    manager.apply(venue(["tv2", "tv3"]));
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(inputsFile, "utf8"))), ["tv2"]);
  } finally {
    manager.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Apple TV profile: pairs in two steps, then keys, power and apps go through the helper, and a helper that dies is reported", async () => {
  // A stand-in helper with the protocol of bluevue_atv.py; the real one needs an Apple TV.
  process.env.BLUEVUE_ATV_HELPER = JSON.stringify([process.execPath, join(import.meta.dirname, "../fixtures/fake-atv-helper.mjs")]);
  appleTvStore.dir = mkdtempSync(join(tmpdir(), "bv-atv-"));
  const { manager, state, cleanup } = setup();
  try {
    manager.apply(site({ devices: [
      { id: "bar", name: "Bar Apple TV", profile: "apple-tv", settings: { host: "192.168.5.40" } },
      { id: "new", name: "New Apple TV", profile: "apple-tv", settings: { host: "192.168.5.99" } },
    ] }));
    const bar = () => state.state.devices.bar;
    const fresh = () => state.state.devices.new;
    await until(() => bar().online && fresh().state.paired === false);
    assert.equal(bar().state.power, "off");
    assert.equal(bar().state.model, "Apple TV 4K");
    assert.deepEqual((bar().state.apps as { id: string }[]).map((a) => a.id), ["com.netflix.Netflix", "com.espn.ScoreCenter"]);

    // An unpaired box is offline and says why; commands to it are refused.
    assert.equal(fresh().online, false);
    await assert.rejects(manager.execute("new", "home"), /paired/);

    // Pairing: the first code, then a second one, and the box comes online by itself.
    assert.deepEqual(await pairAppleTv("192.168.5.99", "start"), { done: false, more: false, message: undefined });
    const first = await pairAppleTv("192.168.5.99", "finish", "1111");
    assert.equal(first.done, false);
    assert.equal(first.more, true);
    assert.match(first.message!, /second code/);
    assert.equal((await pairAppleTv("192.168.5.99", "finish", "2222")).done, true);
    await until(() => fresh().online);
    await pairAppleTv("192.168.5.99", "start");
    await assert.rejects(pairAppleTv("192.168.5.99", "finish", "0000"), /doesn't match/);

    // Power is discrete and the box's own report sets the state.
    await manager.capability("bar", "power", "on");
    assert.equal(bar().state.power, "on");
    await manager.execute("bar", "key", { key: "select" });
    await manager.execute("bar", "play_pause");
    await assert.rejects(manager.execute("bar", "key", { key: "sideways" }), /key/);
    await manager.execute("bar", "open_app", { app: "com.netflix.Netflix" });
    await until(() => bar().state.app === "Netflix");
    assert.equal(bar().state.appId, "com.netflix.Netflix");

    assert.deepEqual(await scanAppleTvs(["192.168.5"]), [{ host: "192.168.5.40", name: "Bar Apple TV", model: "Apple TV 4K", mac: "AA:BB:CC:00:00:01" }]);
    await assert.rejects(scanAppleTvs(["nope"]), /isn't a network/);

    // The helper dying takes the boxes offline with a reason, not silently.
    const runtime = (manager as unknown as { runtimes: Map<string, { conn: { send: (p: unknown) => Promise<unknown> } }> }).runtimes.get("bar")!;
    await assert.rejects(runtime.conn.send({ kind: "appletv", key: "crash" }), /helper stopped/);
    await until(() => !bar().online);
    assert.match(bar().error ?? "", /helper stopped/);
  } finally {
    cleanup();
    appleTvHelper.stop();
    delete process.env.BLUEVUE_ATV_HELPER;
  }
});

test("writing to an Apple TV helper that no longer reads doesn't stop the server", async () => {
  process.env.BLUEVUE_ATV_HELPER = JSON.stringify([process.execPath, "-e", "require('fs').closeSync(0); setInterval(() => {}, 1000)", "--"]);
  appleTvStore.dir = mkdtempSync(join(tmpdir(), "bv-atv-"));
  const uncaught: Error[] = [];
  const note = (err: Error) => uncaught.push(err);
  process.on("uncaughtException", note);
  try {
    for (let i = 0; i < 8; i++) await assert.rejects(appleTvHelper.request({ op: "open", host: "192.168.5.40" }, 250), /Apple TV helper/);
    assert.deepEqual(uncaught, []);
  } finally {
    process.off("uncaughtException", note);
    appleTvHelper.stop();
    delete process.env.BLUEVUE_ATV_HELPER;
  }
});

test("TCL Google TV remote profile in simulation follows on/off", async () => {
  const { manager, state, cleanup } = setup([], true);
  try {
    manager.apply(site({ devices: [{ id: "tv", name: "TV", profile: "tcl-google-tv-remote", settings: { host: "10.0.0.9" } }] }));
    await until(() => state.state.devices.tv?.online === true);
    await manager.capability("tv", "power", "off");
    assert.equal(state.state.devices.tv.state.power, "off");
    await manager.capability("tv", "power", "on");
    assert.equal(state.state.devices.tv.state.power, "on");
  } finally {
    cleanup();
  }
});

test("group commands start panels one after another but don't wait for each to finish", async () => {
  const slow = { id: "slow-tv", name: "Slow TV", transport: { type: "tcp", port: 1 }, settings: [{ key: "host", label: "IP", type: "string" }], commands: { power_on: { steps: [{ delay: 400 }] }, power_off: { steps: [{ delay: 400 }] } }, capabilities: { power: { on: "power_on", off: "power_off" } } };
  const { manager, cleanup } = setup([slow], true);
  try {
    const devices = [1, 2, 3, 4, 5].map((n) => ({ id: `tv${n}`, name: `TV ${n}`, profile: "slow-tv", settings: { host: "10.0.0.1" } }));
    manager.apply(site({ devices, groups: [{ id: "wall", name: "Wall", kind: "wall", devices: devices.map((d) => d.id), staggerMs: 50, columns: 5 }] }));
    const t0 = Date.now();
    await manager.groupCapability("wall", "power", "on");
    const took = Date.now() - t0;
    // One at a time would take 5 x 400ms plus gaps; staggered starts take about 400 + 4 x 50.
    assert.ok(took < 1200, `took ${took}ms`);
    assert.ok(took >= 550, `took ${took}ms`);
  } finally {
    cleanup();
  }
});

test("a wall's mosaic link must name a saved device", () => {
  const s = SiteSchema.parse({ devices: [{ id: "tv1", name: "TV", profile: "tcl-google-tv-remote", settings: { host: "1.2.3.4" } }], groups: [{ id: "w", name: "W", kind: "wall", devices: ["tv1"], mosaic: { device: "nope", group: "main" } }] });
  assert.deepEqual(checkSite(s), ['group w: unknown mosaic device "nope"']);
});

test("built-in PJLink profile: queries power and input, reads replies", async () => {
  const got: string[] = [];
  const projector = createTcpServer((sock) => {
    let buf = "";
    sock.on("data", (d) => {
      buf += d;
      for (let i; (i = buf.indexOf("\r")) >= 0; buf = buf.slice(i + 1)) {
        const cmd = buf.slice(0, i);
        got.push(cmd);
        if (cmd === "%1POWR ?") sock.write("%1POWR=3\r");
        if (cmd === "%1INPT ?") sock.write("%1INPT=32\r");
        if (cmd === "%1AVMT 31") sock.write("%1AVMT=OK\r%1AVMT=31\r");
      }
    });
  });
  await new Promise<void>((r) => projector.listen(0, "127.0.0.1", r));
  const { manager, state, cleanup } = setup();
  try {
    manager.apply(site({ devices: [{ id: "pj", name: "PJ", profile: "pjlink", settings: { host: "127.0.0.1", port: (projector.address() as { port: number }).port } }] }));
    await until(() => state.state.devices.pj.state.power === "warming" && state.state.devices.pj.state.input === "32");
    await manager.execute("pj", "av_mute", { mute: true });
    await until(() => state.state.devices.pj.state.muted === true);
    assert.ok(got.includes("%1AVMT 31"));
  } finally {
    cleanup();
    projector.close();
  }
});

test("mosaic engine profile: reads walls and presets live, recalls with the API key, follows the engine", async () => {
  // A fake mosaic engine following CONTROL_API.md: two canvases, each with its own walls and sound outputs.
  const requests: { method: string; path: string; canvas: string; key?: string; type?: string; body: string }[] = [];
  const canvasState = (wall: string) => ({
    groups: [
      { id: wall, name: "Main wall", displays: 16, activePreset: "camera-1-full", presets: [{ id: "camera-1-full", name: "Camera 1 full" }, { id: "camera-slides", name: "Camera + slides" }], showing: [{ name: "Camera 1", type: "ndi", ndiName: "CAM (1)", signal: "ok" }], noSignal: [] as string[] },
      { id: "double-wide", name: "Double wide", displays: 1, activePreset: "", presets: [] as { id: string; name: string }[], showing: [], noSignal: ["GFX-PC (Slides)"] },
    ],
    endpoints: [{ id: "wall-pc-1", name: "Wall PC 1", online: true, displays: 4, displaysOk: 4 }],
    scenes: [{ id: "opening", name: "Opening" }],
    layouts: [{ id: "venue", name: "Venue", active: true }],
    layout: { id: "venue", name: wall === "main-wall" ? "Venue" : "Bar tower" },
    ndi: { available: true, streams: ["ZOWIEBOXPRO-54447 (ZowieBox-54447)", "GFX-PC (Slides)"] },
    audioOutputs: [
      { id: "bar", name: "Bar speakers", source: "GFX-PC (Slides)", device: "", channelPair: 0, volumeDb: 0, mute: false, matchWall: true, delayMs: 0, enabled: true },
      { id: "patio", name: "Patio", source: "", device: "", channelPair: 1, volumeDb: -10, mute: false, matchWall: true, delayMs: 0, enabled: true },
    ],
  });
  const canvases: Record<string, ReturnType<typeof canvasState>> = { "canvas-1": canvasState("main-wall"), "canvas-2": canvasState("tower") };
  const engine = createHttpServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const url = new URL(req.url!, "http://x");
      const canvasId = req.headers["x-mosaic-canvas"] ?? url.searchParams.get("canvas") ?? "";
      requests.push({ method: req.method!, path: url.pathname, canvas: String(canvasId), key: req.headers["x-api-key"] as string, type: req.headers["content-type"], body });
      const send = (status: number, data: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
      const c = canvases[String(canvasId || "canvas-1")];
      if (!c) return send(req.method === "GET" ? 500 : 409, { error: `canvas '${canvasId}' isn't running any more` });
      const { audioOutputs, ...control } = c;
      if (req.method === "GET" && url.pathname === "/api/control") return send(200, control);
      if (req.method === "GET" && url.pathname === "/api/layout") return send(200, { id: "venue", outputs: [], audioOutputs });
      if (req.method === "GET" && url.pathname === "/api/audio") return send(200, { outputs: audioOutputs.map((o) => ({ id: o.id, levelDb: [-20, -20], error: "", sourceError: o.source ? "" : "no such stream" })) });
      if (req.method !== "GET") {
        if (!body && req.headers["content-length"] !== "0") return send(400, { error: "body or Content-Length: 0 required" });
        if (req.headers["x-api-key"] !== "secret") return send(401, { error: "API key required" });
        if (req.method === "PUT" && url.pathname === "/api/layout") {
          c.audioOutputs = JSON.parse(body).audioOutputs; // the whole list replaces the old one
          return send(200, {});
        }
        const m = /^\/api\/walls\/([^/]+)\/(presets\/([^/]+)\/recall|show|clear|restart)$/.exec(url.pathname);
        const group = m && c.groups.find((g) => g.id === m[1]);
        if (!group) return send(404, { error: "no such wall group" });
        if (m[2] === "restart") return send(200, { group: group.id, restarted: [`${group.id}--video`] });
        if (m[3]) {
          if (!group.presets.some((p) => p.id === m[3])) return send(404, { error: `no such preset in group '${group.id}'` });
          group.activePreset = m[3];
          return send(200, { group: group.id, recalled: m[3], transitionMs: JSON.parse(body).transitionMs });
        }
        group.activePreset = "";
        return send(200, { group: group.id });
      }
      send(404, { error: "not found" });
    });
  });
  await new Promise<void>((r) => engine.listen(0, "127.0.0.1", r));
  const { manager, state, cleanup } = setup();
  try {
    const port = (engine.address() as { port: number }).port;
    manager.apply(site({ devices: [
      { id: "mosaic", name: "Mosaic", profile: "mosaic-engine", settings: { host: "127.0.0.1", port, apiKey: "secret" } },
      { id: "tower", name: "Bar tower", profile: "mosaic-engine", settings: { host: "127.0.0.1", port, apiKey: "secret", canvas: "canvas-2" } },
    ] }));
    const st = () => state.state.devices.mosaic.state;
    const tw = () => state.state.devices.tower.state;

    // Everything comes from GET /api/control, per canvas.
    await until(() => Array.isArray(st().groupList) && Array.isArray(tw().groupList) && Array.isArray(st().audioOutputs) && st()["audio.patio.problem"] !== undefined);
    assert.deepEqual((st().groupList as { id: string }[]).map((g) => g.id), ["main-wall", "double-wide"]);
    assert.deepEqual((tw().groupList as { id: string }[]).map((g) => g.id), ["tower", "double-wide"]);
    assert.equal(tw().layout, "Bar tower");
    assert.equal(st()["groups.main-wall.activePreset"], "camera-1-full");
    assert.deepEqual((st()["groups.main-wall.presets"] as { id: string }[]).map((p) => p.id), ["camera-1-full", "camera-slides"]);
    assert.deepEqual((st()["groups.main-wall.showing"] as { name: string }[]).map((x) => x.name), ["Camera 1"]);
    assert.deepEqual(st()["groups.double-wide.noSignal"], ["GFX-PC (Slides)"]);
    assert.deepEqual(st().streams, canvases["canvas-1"].ndi.streams);
    assert.equal(st()["endpoints.wall-pc-1.online"], true);
    assert.equal(st().layout, "Venue");
    assert.equal(st()["audio.patio.volumeDb"], -10);
    assert.equal(st()["audio.patio.problem"], "no such stream");
    assert.equal(st()["audio.bar.problem"], "");

    await manager.execute("mosaic", "recall_preset", { group: "main-wall", preset: "camera-slides", transitionMs: 800 });
    const recall = requests.find((r) => r.path === "/api/walls/main-wall/presets/camera-slides/recall")!;
    assert.deepEqual({ canvas: recall.canvas, key: recall.key, type: recall.type, body: JSON.parse(recall.body) }, { canvas: "", key: "secret", type: "application/json", body: { transitionMs: 800 } });
    assert.equal(st()["groups.main-wall.activePreset"], "camera-slides");

    // The second device controls only its own canvas.
    await manager.execute("tower", "recall_preset", { group: "tower", preset: "camera-slides" });
    assert.equal(canvases["canvas-2"].groups[0].activePreset, "camera-slides");
    assert.equal(requests.find((r) => r.path === "/api/walls/tower/presets/camera-slides/recall")!.canvas, "canvas-2");
    await manager.execute("tower", "restart_videos", { group: "tower" });
    assert.equal(requests.find((r) => r.path === "/api/walls/tower/restart")!.canvas, "canvas-2");

    // Stream names with spaces and parentheses are sent as proper JSON.
    await manager.execute("mosaic", "show_stream", { group: "double-wide", ndiName: 'GFX-PC (Slides) "B"' });
    assert.deepEqual(JSON.parse(requests.find((r) => r.path === "/api/walls/double-wide/show")!.body), { ndiName: 'GFX-PC (Slides) "B"', transitionMs: 500 });

    await assert.rejects(manager.execute("mosaic", "recall_preset", { group: "main-wall", preset: "nope" }), /HTTP 404 Not Found: no such preset in group 'main-wall'/); // the engine's own reason is shown

    // Sound: one value of one output changes; the rest of the list goes back as it was, including
    // a change someone made in the editor a moment ago.
    canvases["canvas-1"].audioOutputs[1].delayMs = 40;
    await manager.execute("mosaic", "audio_volume", { output: "bar", volumeDb: -12 });
    await manager.execute("mosaic", "audio_mute", { output: "patio", mute: true });
    await manager.execute("mosaic", "audio_source", { output: "patio", source: "ZOWIEBOXPRO-54447 (ZowieBox-54447)" });
    const outs = canvases["canvas-1"].audioOutputs;
    assert.deepEqual(outs.map((o) => [o.id, o.volumeDb, o.mute, o.source, o.delayMs]), [
      ["bar", -12, false, "GFX-PC (Slides)", 0],
      ["patio", -10, true, "ZOWIEBOXPRO-54447 (ZowieBox-54447)", 40],
    ]);
    assert.equal(st()["audio.bar.volumeDb"], -12);
    assert.equal(canvases["canvas-2"].audioOutputs[0].volumeDb, 0);
    // An output that isn't there is refused before anything is sent, so no list gets wiped.
    const puts = requests.filter((r) => r.method === "PUT").length;
    await assert.rejects(manager.execute("mosaic", "audio_mute", { output: "lobby", mute: true }), /no item with id "lobby"/);
    assert.equal(requests.filter((r) => r.method === "PUT").length, puts);
    assert.equal(canvases["canvas-1"].audioOutputs.length, 2);

    // A change made in the mosaic editor shows up on the next poll.
    canvases["canvas-1"].groups[0].activePreset = "camera-1-full";
    await until(() => st()["groups.main-wall.activePreset"] === "camera-1-full", 5000);

    // A stopped canvas is refused (409), not applied to another wall.
    delete canvases["canvas-2"];
    await assert.rejects(manager.execute("tower", "clear", { group: "tower" }), /HTTP 409/);
    assert.equal(canvases["canvas-1"].groups[0].activePreset, "camera-1-full");
  } finally {
    cleanup();
    engine.close();
  }
});

test("mosaic engine profile: splits a wall, fills its slots, switches content and the background, and reads the result back", async () => {
  // A fake engine with the arrangement, background and playlist requests of CONTROL_API.md.
  const requests: { method: string; path: string; body: any }[] = [];
  const names: Record<string, string[]> = { full: ["Whole"], two: ["Left", "Right"], quad: ["Top left", "Top right", "Bottom left", "Bottom right"] };
  const wall = { id: "ultrawide", name: "Ultrawide", on: true, arrangement: "full", content: [{ ndiName: "PC (Cam 1)", playlist: "" }] as { ndiName: string; playlist: string; effect?: unknown }[], presets: [] as { id: string; name: string }[] };
  const background: Record<string, unknown> = { on: false, chosen: false, ndiName: "", playlist: "", video: "", signal: "empty" };
  const identify: unknown[] = [];
  const black = [false, false, false, false]; // the receiving PC's four screens
  const control = () => ({
    groups: [{
      id: wall.id, name: wall.name, activePreset: "", presets: wall.presets, showing: [], noSignal: [],
      on: wall.on, arrangement: wall.on ? wall.arrangement : "",
      slots: wall.on ? names[wall.arrangement].map((name, i) => ({ slot: i + 1, name, ndiName: wall.content[i]?.ndiName ?? "", playlist: wall.content[i]?.playlist ?? "", video: "", ...(wall.content[i]?.effect ? { effect: wall.content[i].effect } : {}), signal: "ok" })) : [],
      arrangements: [{ id: "full", name: "One stream", slots: 1 }, { id: "two", name: "Two side by side", slots: 2 }, { id: "quad", name: "Four", slots: 4 }],
    }],
    endpoints: [{
      id: "wall-pc-1", name: "Wall PC 1", online: true, displays: 4, displaysOk: 4, blank: black.every(Boolean), displaysBlank: black.filter(Boolean).length,
      screens: black.map((blank, i) => ({ display: i + 1, name: `Screen ${i + 1}`, output: `HDMI-${i + 1}`, blank, ok: true })),
    }],
    scenes: [], layouts: [], layout: { id: "venue", name: "Venue" },
    ndi: { available: true, streams: ["PC (Cam 1)", "PC (Cam 2)"] },
    playlists: [{ id: "Game day", name: "Game day", videos: 2 }],
    background,
  });
  const engine = createHttpServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const url = new URL(req.url!, "http://x");
      const send = (status: number, data: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
      if (req.method === "GET") {
        if (url.pathname === "/api/control") return send(200, control());
        if (url.pathname === "/api/canvases") return send(200, { canvases: [{ id: "canvas-1", name: "Inside bar", running: true, error: "" }, { id: "canvas-2", name: "Bar tower", running: false, error: "lost its GPU" }] });
        if (url.pathname === "/api/layout") return send(200, { audioOutputs: [] });
        if (url.pathname === "/api/audio") return send(200, { outputs: [] });
        if (url.pathname === "/api/media") return send(200, { folder: "C:/media", files: [{ name: "logo.png", bytes: 10, kind: "image" }, { name: "ambient.mp4", bytes: 20, kind: "video" }, { name: "promo.mov", bytes: 30, kind: "video" }] });
        if (url.pathname === "/api/effects") return send(200, { effects: [{ id: "pour", name: "Fresh pour", about: "Beer", colors: ["#fa9e14", "#8c3305", "#fff2d1"], code: "long" }, { id: "silk", name: "Silk", about: "Satin", colors: [], code: "long" }], prelude: "long", entry: "long" });
        return send(404, { error: "not found" });
      }
      const body = JSON.parse(raw || "{}");
      requests.push({ method: req.method!, path: url.pathname, body });
      const fill = (b: any) => ({ ndiName: b.ndiName ?? "", playlist: b.playlist ?? "", ...(b.effect ? { effect: b.effect } : {}) });
      let m;
      if (url.pathname === "/api/walls/ultrawide/arrange") {
        if (!names[body.arrangement]) return send(400, { error: "no such arrangement" });
        wall.arrangement = body.arrangement;
        wall.on = true;
        return send(200, {});
      }
      if ((m = /^\/api\/walls\/ultrawide\/slots\/(\d+)$/.exec(url.pathname))) {
        if (Number(m[1]) > names[wall.arrangement].length) return send(400, { error: `no slot ${m[1]}` });
        wall.content[Number(m[1]) - 1] = fill(body);
        return send(200, {});
      }
      if (url.pathname === "/api/walls/ultrawide/content") { wall.on = body.on; return send(200, {}); }
      if (url.pathname === "/api/walls/ultrawide/presets") { wall.presets.push({ id: String(body.name).toLowerCase().replace(/ /g, "-"), name: body.name }); return send(201, {}); }
      if (url.pathname === "/api/background") {
        if (body.ndiName || body.playlist || body.video || body.effect) delete background.effect;
        if (body.ndiName || body.playlist || body.video || body.effect) Object.assign(background, fill(body), { video: body.video ?? "", chosen: true, signal: "ok" });
        background.on = body.on ?? true;
        return send(200, background);
      }
      if (url.pathname === "/api/endpoints/wall-pc-1/identify") { identify.push(body); return send(200, {}); }
      if (url.pathname === "/api/endpoints/wall-pc-1/blank") { black.fill(body.on); return send(200, {}); }
      if ((m = /^\/api\/endpoints\/wall-pc-1\/displays\/(\d+)\/blank$/.exec(url.pathname))) {
        if (Number(m[1]) > black.length) return send(400, { error: `no screen ${m[1]}` });
        black[Number(m[1]) - 1] = body.on;
        return send(200, {});
      }
      if (/^\/api\/endpoints\/[^/]+\/(displays\/\d+\/)?blank$/.test(url.pathname)) return send(404, { error: "no such endpoint" });
      send(404, { error: "not found" });
    });
  });
  await new Promise<void>((r) => engine.listen(0, "127.0.0.1", r));
  const { manager, state, cleanup } = setup();
  try {
    manager.apply(site({ devices: [{ id: "m", name: "M", profile: "mosaic-engine", settings: { host: "127.0.0.1", port: (engine.address() as { port: number }).port } }] }));
    const st = () => state.state.devices.m.state;
    const slots = () => (st().groupList as { slots: { slot: number; name: string; ndiName: string; playlist: string }[] }[])[0].slots;
    await until(() => Array.isArray(st().groupList) && Array.isArray(st().canvasList));
    assert.equal(st()["groups.ultrawide.arrangement"], "full");
    assert.equal(st()["groups.ultrawide.on"], true);
    assert.deepEqual((st()["groups.ultrawide.arrangements"] as { id: string }[]).map((a) => a.id), ["full", "two", "quad"]);
    assert.deepEqual(st().playlists, [{ id: "Game day", name: "Game day", videos: 2 }]);
    assert.equal(st()["background.signal"], "empty");
    assert.equal(st()["canvases.canvas-2.running"], false);
    assert.equal(st()["canvases.canvas-2.error"], "lost its GPU");

    // Each change is followed by a fresh read, so the state is right without waiting for the poll.
    await manager.execute("m", "arrange", { group: "ultrawide", arrangement: "two" });
    assert.deepEqual(requests.at(-1), { method: "POST", path: "/api/walls/ultrawide/arrange", body: { arrangement: "two", transitionMs: 500 } });
    assert.equal(st()["groups.ultrawide.arrangement"], "two");
    assert.deepEqual(slots().map((s) => [s.slot, s.name, s.ndiName]), [[1, "Left", "PC (Cam 1)"], [2, "Right", ""]]);

    await manager.execute("m", "slot_stream", { group: "ultrawide", slot: 2, ndiName: "PC (Cam 2)", transitionMs: 300 });
    assert.deepEqual(requests.at(-1), { method: "POST", path: "/api/walls/ultrawide/slots/2", body: { ndiName: "PC (Cam 2)", transitionMs: 300 } });
    assert.equal(slots()[1].ndiName, "PC (Cam 2)");
    await manager.execute("m", "slot_playlist", { group: "ultrawide", slot: 1, playlist: "Game day" });
    assert.deepEqual(slots().map((s) => [s.ndiName, s.playlist]), [["", "Game day"], ["PC (Cam 2)", ""]]);
    await manager.execute("m", "slot_empty", { group: "ultrawide", slot: 2 });
    assert.deepEqual(requests.at(-1), { method: "POST", path: "/api/walls/ultrawide/slots/2", body: {} });
    assert.equal(slots()[1].ndiName, "");
    await assert.rejects(manager.execute("m", "slot_stream", { group: "ultrawide", slot: 3, ndiName: "PC (Cam 2)" }), /HTTP 400 Bad Request: no slot 3/);

    await manager.execute("m", "content", { group: "ultrawide", on: false });
    assert.deepEqual(requests.at(-1)!.body, { on: false, transitionMs: 500 });
    assert.equal(st()["groups.ultrawide.on"], false);
    await manager.execute("m", "content", { group: "ultrawide", on: true });
    assert.equal(st()["groups.ultrawide.on"], true);

    await manager.execute("m", "save_preset", { group: "ultrawide", name: "Game day split" });
    assert.deepEqual((st()["groups.ultrawide.presets"] as { id: string }[]).map((p) => p.id), ["game-day-split"]);

    await manager.execute("m", "background_playlist", { playlist: "Game day" });
    assert.deepEqual(requests.at(-1)!.body, { on: true, playlist: "Game day", transitionMs: 1000 });
    assert.deepEqual([st()["background.on"], st()["background.playlist"], st()["background.signal"]], [true, "Game day", "ok"]);
    await manager.execute("m", "background_on", { on: false });
    assert.equal(st()["background.on"], false);
    assert.equal(st()["background.playlist"], "Game day");
    await manager.execute("m", "background_stream", { ndiName: "PC (Cam 1)" });
    assert.equal(st()["background.ndiName"], "PC (Cam 1)");

    // One video file as the background. The picker offers the media folder's videos, not its pictures.
    await until(() => Array.isArray(st().videos));
    assert.deepEqual((st().videos as { name: string }[]).map((v) => v.name), ["ambient.mp4", "promo.mov"]);
    await manager.execute("m", "background_video", { video: "ambient.mp4" });
    assert.deepEqual(requests.at(-1), { method: "POST", path: "/api/background", body: { video: "ambient.mp4", on: true, transitionMs: 1000 } });
    assert.deepEqual([st()["background.video"], st()["background.ndiName"], st()["background.on"]], ["ambient.mp4", "", true]);

    // An animation the engine draws itself: the list comes without the drawing code.
    await until(() => Array.isArray(st().effects));
    assert.deepEqual((st().effects as object[])[0], { id: "pour", name: "Fresh pour", about: "Beer", colors: ["#fa9e14", "#8c3305", "#fff2d1"] });
    assert.equal(st()["background.effect"], "");
    await manager.execute("m", "background_effect", { effect: "pour", before: "video:ambient.mp4" });
    assert.deepEqual(requests.at(-1), { method: "POST", path: "/api/background", body: { on: true, effect: { id: "pour", cycle: [], everyMinutes: 5, speed: 1, brightness: 1 }, transitionMs: 1000 } });
    assert.deepEqual([st()["background.effectId"], st()["background.video"], st()["background.before"]], ["pour", "", "video:ambient.mp4"]);
    // Several taking turns, in one piece of a wall.
    await manager.execute("m", "slot_effect", { group: "ultrawide", slot: 1, effect: "silk", cycle: "silk, pour", everyMinutes: 2 });
    assert.deepEqual(requests.at(-1), { method: "POST", path: "/api/walls/ultrawide/slots/1", body: { effect: { id: "silk", cycle: ["silk", "pour"], everyMinutes: 2, speed: 1, brightness: 1 }, transitionMs: 500 } });
    assert.equal((slots()[0] as { effect?: { id: string } }).effect?.id, "silk");
    // Something else as the background: no animation is left behind in the state.
    await manager.execute("m", "background_video", { video: "ambient.mp4" });
    assert.deepEqual([st()["background.effect"], st()["background.effectId"]], ["", ""]);

    await manager.execute("m", "identify_screens", { endpoint: "wall-pc-1" });
    assert.deepEqual(identify, [{ on: true }]);

    // One screen of the PC to black and back, then all of them; the PC itself stays on.
    const screens = () => (st()["endpoints.wall-pc-1.screens"] as { display: number; blank: boolean }[]).map((x) => x.blank);
    assert.deepEqual(screens(), [false, false, false, false]);
    await manager.execute("m", "screen_off", { endpoint: "wall-pc-1", display: 3 });
    assert.deepEqual(requests.at(-1), { method: "POST", path: "/api/endpoints/wall-pc-1/displays/3/blank", body: { on: true } });
    assert.deepEqual(screens(), [false, false, true, false]);
    assert.equal(st()["endpoints.wall-pc-1.blank"], false);
    await manager.execute("m", "screen_on", { endpoint: "wall-pc-1", display: 3 });
    assert.deepEqual(requests.at(-1)!.body, { on: false });
    assert.deepEqual(screens(), [false, false, false, false]);
    await manager.execute("m", "pc_screens_off", { endpoint: "wall-pc-1" });
    assert.deepEqual(requests.at(-1), { method: "POST", path: "/api/endpoints/wall-pc-1/blank", body: { on: true } });
    assert.deepEqual([screens(), st()["endpoints.wall-pc-1.blank"], st()["endpoints.wall-pc-1.online"]], [[true, true, true, true], true, true]);
    await manager.execute("m", "pc_screens_on", { endpoint: "wall-pc-1" });
    assert.deepEqual([screens(), st()["endpoints.wall-pc-1.blank"]], [[false, false, false, false], false]);
    // The engine's own reason comes back for a screen or a PC that isn't there.
    await assert.rejects(manager.execute("m", "screen_off", { endpoint: "wall-pc-1", display: 9 }), /HTTP 400 Bad Request: no screen 9/);
    await assert.rejects(manager.execute("m", "pc_screens_off", { endpoint: "nope" }), /HTTP 404 Not Found: no such endpoint/);
  } finally {
    cleanup();
    engine.close();
  }
});

test("simulated mosaic engines differ per canvas and react to splits, slots, content and the background", async () => {
  const { manager, state, cleanup } = setup([], true);
  try {
    const dev = (id: string, canvas?: string) => ({ id, name: id, profile: "mosaic-engine", settings: { host: "10.0.10.60", ...(canvas ? { canvas } : {}) } });
    manager.apply(site({ devices: [dev("inside", "canvas-1"), dev("ultra", "canvas-3"), dev("outside", "canvas-4"), dev("other", "canvas-9"), dev("plain")] }));
    const st = (id: string) => state.state.devices[id].state;
    const slots = (id: string) => (st(id)["groups.wall.slots"] as { slot: number; name: string; ndiName: string; playlist: string; signal: string }[]);
    const names = (id: string) => slots(id).map((s) => s.name);

    // Each canvas has its own wall; a canvas the profile doesn't list, or none, gets the first.
    assert.deepEqual(["inside", "ultra", "outside"].map((id) => [(st(id).groupList as { name: string }[])[0].name, st(id)["groups.wall.arrangement"], slots(id).length]), [["Centre 2x2", "quad", 4], ["Ultrawide", "five", 5], ["outside tv", "full", 1]]);
    assert.deepEqual(names("inside"), ["Top left", "Top right", "Bottom left", "Bottom right"]);
    assert.deepEqual(names("ultra"), ["Main", "Left top", "Left bottom", "Right top", "Right bottom"]);
    assert.deepEqual((st("ultra")["groups.wall.presets"] as { id: string }[]).map((p) => p.id), ["box-1-box-2", "box-3-box-4", "chive-box-1", "apple-box-1", "box-1-main", "chive-main", "apple-main", "box-1-centre", "chive-wide", "video"]);
    assert.deepEqual([st("inside")["background.on"], st("ultra")["background.on"]], [true, false]);
    assert.equal((st("other").groupList as { name: string }[])[0].name, "Centre 2x2");
    assert.equal((st("plain").groupList as { name: string }[])[0].name, "Centre 2x2");
    assert.equal((st("inside").streams as string[]).length, 6);

    // One quadrant changes; the others and the other canvases are untouched.
    const before = slots("ultra");
    await manager.execute("inside", "slot_stream", { group: "wall", slot: 3, ndiName: "APPLE1 (ZowieBoxPro-54399)" });
    assert.deepEqual(slots("inside").map((s) => s.ndiName), ["BOX1 (ZowieBoxPro-54506)", "BOX2 (ZowieBoxPro-54404)", "APPLE1 (ZowieBoxPro-54399)", "BOX4 (ZowieBoxPro-54372)"]);
    assert.deepEqual(slots("ultra"), before);
    await manager.execute("inside", "slot_playlist", { group: "wall", slot: 4, playlist: "Game day" });
    assert.deepEqual([slots("inside")[3].ndiName, slots("inside")[3].playlist], ["", "Game day"]);
    await manager.execute("inside", "slot_empty", { group: "wall", slot: 2 });
    assert.deepEqual([slots("inside")[1].ndiName, slots("inside")[1].signal], ["", "empty"]);
    await assert.rejects(manager.execute("inside", "slot_stream", { group: "wall", slot: 9, ndiName: "x" }), /no item with slot "9"/);

    // A new split keeps what the same-numbered pieces played.
    await manager.execute("inside", "arrange", { group: "wall", arrangement: "two" });
    assert.equal(st("inside")["groups.wall.arrangement"], "two");
    assert.deepEqual(slots("inside").map((s) => [s.name, s.ndiName]), [["Left", "BOX1 (ZowieBoxPro-54506)"], ["Right", ""]]);
    // One stream across the whole wall.
    await manager.execute("inside", "show_stream", { group: "wall", ndiName: "CHIVE (ZowieBoxPro-54441)" });
    assert.equal(st("inside")["groups.wall.arrangement"], "full");
    assert.deepEqual(slots("inside").map((s) => [s.name, s.ndiName]), [["Whole", "CHIVE (ZowieBoxPro-54441)"]]);

    await manager.execute("inside", "content", { group: "wall", on: false });
    assert.equal(st("inside")["groups.wall.on"], false);
    await manager.execute("inside", "recall_preset", { group: "wall", preset: "box-2" });
    assert.deepEqual([st("inside")["groups.wall.on"], st("inside")["groups.wall.activePreset"]], [true, "box-2"]);

    // The background changes without touching the wall.
    const wall = slots("inside");
    await manager.execute("inside", "background_stream", { ndiName: "BOX3 (ZowieBoxPro-54447)" });
    await manager.execute("inside", "background_video", { video: "promo.mp4" });
    assert.deepEqual([st("inside")["background.video"], st("inside")["background.ndiName"], st("inside")["background.on"]], ["promo.mp4", "", true]);
    await manager.execute("inside", "background_effect", { effect: "sunset" });
    assert.deepEqual([(st("inside")["background.effect"] as { id: string }).id, st("inside")["background.video"], st("ultra")["background.effect"]], ["sunset", "", undefined]);
    await manager.execute("inside", "background_on", { on: false });
    assert.equal(st("inside")["background.on"], false);
    assert.deepEqual(slots("inside"), wall);

    // Screens of the simulated wall PC go black one at a time or all together, on one canvas only.
    const black = (id: string) => (st(id)["endpoints.wall-pc.screens"] as { blank: boolean }[]).map((x) => x.blank);
    await manager.execute("inside", "screen_off", { endpoint: "wall-pc", display: 2 });
    assert.deepEqual([black("inside"), black("ultra")], [[false, true, false, false], [false, false, false, false]]);
    await manager.execute("inside", "pc_screens_off", { endpoint: "wall-pc" });
    assert.deepEqual([black("inside"), st("inside")["endpoints.wall-pc.blank"]], [[true, true, true, true], true]);
    await manager.execute("inside", "screen_on", { endpoint: "wall-pc", display: 4 });
    assert.deepEqual([black("inside"), st("inside")["endpoints.wall-pc.blank"]], [[true, true, true, false], false]);
    await manager.execute("inside", "pc_screens_on", { endpoint: "wall-pc" });
    assert.deepEqual(black("inside"), [false, false, false, false]);
    await assert.rejects(manager.execute("inside", "screen_off", { endpoint: "wall-pc", display: 9 }), /no item with display "9"/);
  } finally {
    cleanup();
  }
});

test("a wall's All off blacks out the screens of its wall PC, and All on brings them back", async () => {
  const { manager, state, cleanup } = setup([], true);
  try {
    manager.apply(site({
      devices: [
        { id: "m", name: "M", profile: "mosaic-engine", settings: { host: "10.0.10.60" } },
        { id: "tv", name: "TV", profile: "tcl-roku-tv", settings: { host: "10.0.10.61" } },
      ],
      groups: [
        { id: "wall", name: "Wall", kind: "wall", devices: ["tv"], mosaic: { device: "m", group: "wall", pc: "wall-pc" } },
        { id: "bare", name: "No TVs of its own", kind: "wall", devices: [], mosaic: { device: "m", group: "wall", pc: "wall-pc" } },
        { id: "plain", name: "Linked, no PC named", kind: "wall", devices: ["tv"], mosaic: { device: "m", group: "wall" } },
      ],
    }));
    const black = () => (state.state.devices.m.state["endpoints.wall-pc.screens"] as { blank: boolean }[]).map((x) => x.blank);
    const tv = () => state.state.devices.tv.state.power;

    await manager.groupCapability("wall", "power", "off");
    assert.deepEqual([black(), tv()], [[true, true, true, true], "off"]);
    await manager.groupCapability("wall", "power", "on");
    assert.deepEqual([black(), tv()], [[false, false, false, false], "on"]);

    // A wall with no TVs in Blue Vue still goes dark.
    await manager.groupCapability("bare", "power", "off");
    assert.deepEqual(black(), [true, true, true, true]);
    await manager.groupCapability("bare", "power", "on");
    // With no PC named, the screens the engine names after the wall go black, and only those.
    await manager.groupCapability("plain", "power", "off");
    assert.deepEqual([black(), tv()], [[true, true, false, false], "off"]);
    await manager.groupCapability("plain", "power", "on");
    assert.deepEqual(black(), [false, false, false, false]);
    // A scene step that turns the wall off by its power command does the same.
    await manager.executeGroup("plain", "power_off");
    assert.deepEqual(black(), [true, true, false, false]);
    await manager.executeGroup("plain", "power_on");
    assert.deepEqual(black(), [false, false, false, false]);
    // Every wall off: every screen of the PC, the ones no wall is named after too.
    await manager.allWalls("off");
    assert.deepEqual([black(), tv()], [[true, true, true, true], "off"]);
    await manager.allWalls("on");
    assert.deepEqual([black(), tv()], [[false, false, false, false], "on"]);
    // Other wall functions don't touch the screens.
    await manager.groupCapability("wall", "source", "select", "hdmi1").catch(() => {});
    assert.deepEqual(black(), [false, false, false, false]);

  } finally {
    cleanup();
  }
});

test("mosaic engine without the API key is refused (401) and says so", async () => {
  const engine = createHttpServer((req, res) => {
    res.writeHead(req.headers["x-api-key"] ? 200 : 401, { "content-type": "application/json" });
    res.end(req.method === "GET" ? JSON.stringify({ groups: [] }) : '{"error":"API key required"}');
  });
  await new Promise<void>((r) => engine.listen(0, "127.0.0.1", r));
  const { manager, cleanup } = setup();
  try {
    manager.apply(site({ devices: [{ id: "m", name: "M", profile: "mosaic-engine", settings: { host: "127.0.0.1", port: (engine.address() as { port: number }).port } }] }));
    await assert.rejects(manager.execute("m", "clear", { group: "main-wall" }), /HTTP 401 Unauthorized: API key required/);
  } finally {
    cleanup();
    engine.close();
  }
});

test("a screen outside any wall is made a wall of its own by the engine, and goes back again", async () => {
  const seen: string[] = [];
  const engine = createHttpServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.method !== "GET") seen.push(`${req.method} ${req.url} ${body}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ groups: [] }));
    });
  });
  await new Promise<void>((r) => engine.listen(0, "127.0.0.1", r));
  const { manager, cleanup } = setup();
  try {
    manager.apply(site({ devices: [{ id: "m", name: "M", profile: "mosaic-engine", settings: { host: "127.0.0.1", port: (engine.address() as { port: number }).port, canvas: "canvas-1" } }] }));
    await manager.execute("m", "screen_wall_make", { output: "out-2", name: "top left" });
    assert.equal(seen[0], 'POST /api/outputs/out-2/group?canvas=canvas-1 {"name": "top left"}');
    await manager.execute("m", "screen_wall_remove", { group: "top-left" });
    assert.equal(seen[1], "DELETE /api/walls/top-left?canvas=canvas-1 ");
  } finally {
    cleanup();
    engine.close();
  }
});

// A pretend ZowieBox: answers like Zowietek's API document, and keeps every write.
async function fakeZowieBox(size = { width: 1920, height: 1080 }) {
  const stream = (venc_chnid: number, desc: string, extra: object) => ({
    followVI: 0, venc_chnid, codec: { selected_id: 1, codec_list: ["H.264", "H.265", "MJPEG"] }, bitrate: 16000000, framerate: 60, keyinterval: 60, rotate: { selected_id: 0 }, ...extra, stream_id: venc_chnid, desc,
  });
  const box = {
    venc: [stream(0, "main", size), stream(1, "sub", { width: 640, height: 360 }), stream(2, "snapshot", { width: 1920, height: 1080 })] as Record<string, unknown>[],
    writes: [] as { url: string; body: any }[],
    status: "00000",
    port: 0,
    close: () => server.close(),
  };
  const server = createHttpServer((req, res) => {
    let text = "";
    req.on("data", (c) => (text += c));
    req.on("end", () => {
      const body = JSON.parse(text);
      let reply: object = { status: box.status, rsp: box.status === "00000" ? "succeed" : "failed" };
      if (req.url!.includes("getinfo")) {
        reply = body.group === "all" ? { status: "00000", rsp: "succeed", all: { venc: box.venc?.map((v) => (v.venc_chnid === 2 ? v : { ...v, real_bitrate: 7500000 })) } } : { status: "00000", rsp: "succeed", data: { hdmi_signal: 1, desc: "1080p60" } };
      } else {
        box.writes.push({ url: req.url!, body });
        // A real encoder may change its bitrate with its size; what goes back must be the first reading.
        if (body.group === "venc" && box.status === "00000") box.venc = body.venc.map((v: any) => (v.width === 1280 ? { ...v, bitrate: 4000000 } : v));
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  box.port = (server.address() as { port: number }).port;
  return box;
}
const zowieBox = (port: number, normalSize: string) => site({ devices: [{ id: "box", name: "BOX3", profile: "zowiebox", settings: { host: "127.0.0.1", port, normalSize, pauseSeconds: 0 } }] });

test("ZowieBox: Fix picture goes to 720 and back, and every other setting of the box stays as it was", async () => {
  const box = await fakeZowieBox();
  const { manager, state, cleanup } = setup();
  try {
    const before = structuredClone(box.venc);
    manager.apply(zowieBox(box.port, "1920x1080"));
    await manager.execute("box", "fix_picture");
    assert.equal(box.writes.length, 2);
    assert.equal(box.writes[0].url, "/video?option=setinfo&login_check_flag=1");
    assert.deepEqual(box.writes[0].body, { group: "venc", venc: before.map((v) => (v.venc_chnid === 0 ? { ...v, width: 1280, height: 720 } : v)) });
    assert.deepEqual(box.writes[1].body, { group: "venc", venc: before });
    assert.deepEqual(box.venc, before);
    assert.equal(state.state.devices.box.state.size, "1920x1080");
    assert.equal(state.state.devices.box.state.input, "1080p60");
    assert.equal(state.state.devices.box.state.answer, "OK");
  } finally {
    cleanup();
    box.close();
  }
});

test("ZowieBox: pressing Fix picture twice, or on a box left on 720, still ends on the normal size", async () => {
  const box = await fakeZowieBox({ width: 1280, height: 720 });
  const { manager, cleanup } = setup();
  try {
    manager.apply(zowieBox(box.port, "3840x2160"));
    await Promise.all([manager.execute("box", "fix_picture"), manager.execute("box", "fix_picture")]);
    assert.deepEqual([box.venc[0].width, box.venc[0].height], [3840, 2160]);
    box.venc[0] = { ...box.venc[0], width: 1280, height: 720 };
    await manager.execute("box", "normal_size");
    assert.deepEqual([box.venc[0].width, box.venc[0].height], [3840, 2160]);
  } finally {
    cleanup();
    box.close();
  }
});

test("ZowieBox: nothing is written when the settings can't be read, a refusal is shown, and Restart box sends Zowietek's command", async () => {
  const box = await fakeZowieBox();
  const { manager, state, cleanup } = setup();
  try {
    manager.apply(zowieBox(box.port, "1920x1080"));
    const venc = box.venc;
    box.venc = undefined as never;
    await assert.rejects(manager.execute("box", "fix_picture"), /hasn't been read/);
    assert.equal(box.writes.length, 0);
    box.venc = venc;
    box.status = "10001";
    await manager.execute("box", "fix_picture");
    assert.equal(state.state.devices.box.state.answer, "No HDMI signal");
    box.status = "00000";
    await manager.execute("box", "restart_box");
    assert.deepEqual(box.writes.at(-1), { url: "/system?option=setinfo&login_check_flag=1", body: { group: "syscontrol", opt: "set_reboot_info", data: { command: "reboot" } } });
  } finally {
    cleanup();
    box.close();
  }
});

test("bad profiles and devices are reported, not fatal", () => {
  const { lib, manager, state, cleanup } = setup();
  try {
    const errors = lib.saveCustom({
      id: "broken-thing", name: "Broken", transport: { type: "tcp", port: 23 },
      commands: { on: { steps: [{ ir: "KEY_POWER" }] }, again: { steps: [{ command: "nope" }] }, x: { steps: [{ send: "{{a | bogus}}" }] } },
    });
    assert.deepEqual(errors.sort(), [
      'command again: unknown command "nope"',
      "command on: a ir step can't be sent over tcp",
      'command x: unknown filter "bogus"',
    ]);
    assert.equal(lib.get("broken-thing"), undefined);

    manager.apply(site({
      devices: [
        { id: "a", name: "A", profile: "does-not-exist" },
        { id: "b", name: "B", profile: "tcl-roku-tv", settings: {} },
      ],
    }));
    assert.match(state.state.devices.a.problem!, /missing or has errors/);
    assert.match(state.state.devices.b.problem!, /"IP address" is required/);

    assert.deepEqual(checkSite(SiteSchema.parse({ groups: [{ id: "g", name: "G", devices: ["ghost"] }] })), ['group g: unknown device "ghost"']);
  } finally {
    cleanup();
  }
});

test("Live Odds: its touchdowns are read, one is played by id, and what goes wrong is said", async () => {
  const asked: string[] = [];
  let offers = [{ id: "g1-home-7", word: "TOUCHDOWN", team: "49ers", league: "NFL", score: "DAL 0, SF 7" }];
  let walls: { id: string; name: string; on: boolean }[] | undefined;
  let refuse = false;
  const server = createHttpServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.method !== "GET") {
        asked.push(`${req.method} ${body}`);
        if (req.url === "/api/walls") walls = [{ id: "canvas-1", name: "Inside bar", on: true }, { id: "canvas-2", name: "Window", on: false }];
        if (refuse) return void res.writeHead(502, { "Content-Type": "application/json" }).end('{"error":"Mosaic doesn\'t answer"}');
        offers = [];
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ offers, playing: asked.length > 0, ...(walls && { walls }) }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { manager, state, cleanup } = setup();
  try {
    manager.apply(site({ devices: [{ id: "odds", name: "Live Odds", profile: "live-odds", settings: { host: "127.0.0.1", port: (server.address() as { port: number }).port } }] }));
    await manager.execute("odds", "read_offers");
    assert.deepEqual(state.state.devices.odds.state.offers, offers);
    await manager.execute("odds", "play", { id: "g1-home-7" });
    assert.deepEqual(state.state.devices.odds.state.offers, []);
    assert.equal(state.state.devices.odds.state.playing, true);
    await manager.execute("odds", "plain");
    await manager.execute("odds", "stop");
    assert.deepEqual(asked, ['POST {"id": "g1-home-7"}', 'POST {"plain": true}', "DELETE "]);
    assert.equal(state.state.devices.odds.state.walls, undefined); // Live Odds 1.4.0 has no choice of walls
    await manager.execute("odds", "wall", { wall: "canvas-2", on: false });
    assert.equal(asked.at(-1), 'POST {"id": "canvas-2", "on": false}');
    assert.deepEqual(state.state.devices.odds.state.walls, walls);
    refuse = true;
    await assert.rejects(() => manager.execute("odds", "touchdown"), /502|Mosaic/);
  } finally {
    cleanup();
    server.close();
  }
});

test("All on brings back what a wall was showing, unless it is off on purpose or would cover another wall", async () => {
  const seen: string[] = [];
  const crop = (x: number, y: number, w: number, h: number) => ({ x, y, w, h });
  const canvases: Record<string, any> = {
    window: { groups: [{ id: "win", name: "Window", on: false, canRestore: true }], outputs: [{ id: "a", group: "win", crop: crop(0, 0, 100, 100) }] },
    bar: {
      groups: [
        { id: "centre", name: "Centre", on: true, canRestore: false },
        { id: "over", name: "Over the centre", on: false, canRestore: true },
        { id: "beside", name: "Beside", on: false, canRestore: true },
        { id: "never", name: "Never filled", on: false, canRestore: false },
        { id: "closed", name: "Off on purpose", on: false, canRestore: true },
      ],
      outputs: [
        { id: "a", group: "centre", crop: crop(0, 0, 200, 200) }, { id: "b", group: "over", crop: crop(50, 50, 50, 50) },
        { id: "c", group: "beside", crop: crop(200, 0, 100, 200) }, { id: "d", group: "never", crop: crop(400, 0, 100, 100) }, { id: "e", group: "closed", crop: crop(600, 0, 100, 100) },
      ],
    },
  };
  const engine = createHttpServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = new URL(req.url!, "http://x");
      const canvas = canvases[url.searchParams.get("canvas") ?? ""];
      const wall = /^\/api\/walls\/([^/]+)\/content$/.exec(url.pathname)?.[1];
      if (req.method === "POST" && wall) {
        seen.push(`${wall} ${JSON.parse(body).on}`);
        Object.assign(canvas.groups.find((g: { id: string }) => g.id === wall), { on: true, canRestore: false });
      } else if (req.method !== "GET") seen.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(url.pathname === "/api/control" ? { groups: canvas.groups } : url.pathname === "/api/outputs" || url.pathname === "/api/layout" ? canvas : {}));
    });
  });
  await new Promise<void>((r) => engine.listen(0, "127.0.0.1", r));
  const port = (engine.address() as { port: number }).port;
  const { manager, state, cleanup } = setup();
  try {
    manager.apply(site({
      rooms: [{ id: "front", name: "Front" }, { id: "main", name: "Main" }],
      devices: [
        { id: "mw", name: "Window", profile: "mosaic-engine", room: "front", settings: { host: "127.0.0.1", port, canvas: "window" } },
        { id: "mb", name: "Bar", profile: "mosaic-engine", room: "main", settings: { host: "127.0.0.1", port, canvas: "bar" }, touch: { walls: { closed: { allOn: false } } } },
        { id: "screen", name: "A device in the front room", profile: "mosaic-engine", room: "front", settings: { host: "127.0.0.1", port, canvas: "window" } },
      ],
      groups: [
        { id: "linked", name: "Bar wall", kind: "wall", devices: [], mosaic: { device: "mb", group: "beside" } },
        { id: "window", name: "Window", kind: "wall", devices: ["screen"] },
      ],
    }));
    const setOutputs = () => { for (const [id, c] of [["mw", "window"], ["mb", "bar"], ["screen", "window"]]) manager.runtime(id).state.outputList = canvases[c].outputs; };
    for (const id of ["mw", "mb", "screen"]) await manager.execute(id, "read_control");
    setOutputs();
    seen.length = 0;

    // Off never touches content.
    await manager.allWalls("off").catch(() => {});
    assert.deepEqual(seen.filter((s) => / true$/.test(s)), []);
    // A linked wall brings back only its own; one with no link, everything in the room it has to itself.
    await manager.groupCapability("linked", "power", "on");
    assert.deepEqual(seen.filter((s) => / true$/.test(s)), ["beside true"]);
    await manager.groupCapability("window", "power", "on").catch(() => {}); // its device has no power of its own
    assert.ok(seen.includes("win true"));
    const switchOff = async () => {
      for (const g of [canvases.window.groups[0], canvases.bar.groups[2]]) Object.assign(g, { on: false, canRestore: true });
      for (const id of ["mw", "mb", "screen"]) await manager.execute(id, "read_control");
      seen.length = 0;
    };
    await switchOff();
    await manager.allWalls("on").catch(() => {});
    const on = new Set(seen.filter((s) => / true$/.test(s)));
    assert.deepEqual([...on].sort(), ["beside true", "win true"]);
    assert.equal(String(state.state.devices.mw.state["groups.win.on"]), "true");
    // Two that are both off and overlap: the bigger one comes on, and only that one.
    await switchOff();
    Object.assign(canvases.bar.groups[0], { on: false, canRestore: true });
    await manager.execute("mb", "read_control");
    await manager.allWalls("on").catch(() => {});
    assert.ok(seen.includes("centre true") && !seen.includes("over true"));
  } finally {
    cleanup();
    engine.close();
  }
});
