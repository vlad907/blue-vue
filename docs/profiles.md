# Writing device profiles

A **profile** (shown as a "device type" in the admin) describes a type of device: how to reach it, the commands it accepts, how to read its state, and which controls to show. Adding a new kind of device means writing a profile, not code. Once you have a profile, add any number of **devices** that use it.

**The easiest way is the admin: Device types → New device type.** Start from a template (TCP, HTTP, serial or IR), then fill in the tabs:
- **Commands:** each command has a **Try it** box that shows exactly what it would send.
- **Feedback & polling:** reply rules have a **Test** box. Paste a sample reply and see what state it produces.
- **IR codes:** a **Learn** button captures codes from the original remote through an iTach.
- **YAML:** covers anything the forms don't, and lets you import or export a profile as a file.

Problems are listed as you type, and saving restarts any devices that use the profile. To change a built-in profile, **Duplicate** it first.

This page describes the file format behind the editor.

- Built-in profiles live in `profiles/builtin/`. They ship with Blue Vue and are read-only.
- Your own profiles go in `data/profiles/`. A custom profile with the same `id` as a built-in replaces it.
- A profile can `extends` another one and override parts of it. The usual case is adding learned IR codes to a built-in:
  ```yaml
  id: xfinity-our-codes
  name: Xfinity (our codes)
  extends: xfinity-ir
  irCodes:
    KEY_1: "0000 006D 0000 0022 0155 00AA ..."
  ```

Examples to copy from:
- `pjlink.yaml`: TCP, with polling and reply rules (a good first read)
- `tcl-roku-tv.yaml`: HTTP, with polling
- `atlas-atmosphere.yaml`: TCP, with subscriptions and pushed updates
- `xfinity-ir.yaml`: IR, with a multi-step tune command

## Skeleton

```yaml
id: acme-projector            # lowercase letters, numbers, dashes
name: Acme Projector
manufacturer: Acme
category: projector           # display, tuner (cable box), player (streaming box), audio, video-wall, switcher, projector, lighting, other. Tuners and players get a remote on the touch panel's Remote tab
discover: roku                # optional: lets "+ Add TVs" find these on the network (androidtv, roku, adb or appletv)

transport:
  type: tcp                   # tcp, udp, http, serial, ir, adb, wol, androidtv, appletv
  port: 4352
  terminator: "\r"            # added to every `send`
  delimiter: "\r"             # splits replies into messages (default "\n")
  minGapMs: 100               # pause between commands

settings:                     # the fields shown when adding a device
  - { key: host, label: IP address, type: string, required: true }

commands:
  power_on:
    label: Power on
    steps: [{ send: "%1POWR 1" }]
  power_off:
    label: Power off
    steps: [{ send: "%1POWR 0" }]

state:
  power: { type: enum, values: ["on", "off"] }

polls:
  - every: 10
    steps: [{ send: "%1POWR ?" }]

feedback:                     # runs on every message from the device
  - regex: '%1POWR=(\d)'
    set: { power: "{{value | map:1=on,*=off}}" }

capabilities:
  power: { on: power_on, off: power_off, state: power }

controls:
  - { type: toggle, label: Power, on: power_on, off: power_off, state: power }
```

## Steps
A command is a list of steps, run in order.

| Step | Example |
|---|---|
| Send text (tcp/udp/serial) | `send: "VOL {{level}}"` (`\r`, `\n` and `\x0D` work) |
| Send bytes | `hex: "AA 01 {{level \| hex:2}}"` |
| HTTP request | `http: { method: POST, path: "/api/input/{{input}}", body: '{"on":true}' }` |
| IR code | `ir: KEY_POWERON` (a name from `irCodes`), plus `repeat: 2` if needed |
| ADB (built in; the TV asks once to allow this machine) | `adb: input keyevent KEYCODE_WAKEUP` |
| Wake-on-LAN | `wol: true` (uses the `mac` setting) |
| Android TV remote: key | `androidtv: { key: HOME }`. Names come from Android's `KEYCODE_*` list (`DPAD_UP`, `TV_INPUT_HDMI_{{input \| digits}}`), or use a number |
| Android TV remote: power | `androidtv: { power: "on" }`. Presses POWER only if the TV reports the other state, and replies with what the TV reported |
| Android TV remote: app link | `androidtv: { appLink: "https://www.youtube.com" }` |
| Apple TV: key, power, app | `appletv: { key: select }` (`up`, `down`, `left`, `right`, `select`, `menu`, `home`, `play_pause`, ...), `appletv: { power: "on" }`, `appletv: { app: "com.netflix.Netflix" }` |
| Wait | `delay: 500`, or `delay: "{{settings.delayMs}}"` |
| Each character | `forEachChar: "{{channel}}"` with nested `steps`, using `{{item}}` |
| Each list item | `forEach: settings.zones` with nested `steps`, using `{{item.index}}` |
| Another command | `command: power_on` (optional `params`) |

Optional parts of a command:
- `params` declares typed inputs (`number`/`integer` with `min`/`max`, `boolean`, `string`, `enum` with `values`). Values are checked before anything is sent.
- `sets` updates state right away. Use it for one-way devices like IR.
- `parse` reads the HTTP or ADB reply.
- Android TV remote devices send their reports as small JSON messages that `feedback` rules read with `jsonPath`: `{"power": true}`, `{"app": "com.netflix.ninja"}`, `{"volume": 12, "volumeMax": 100, "muted": false}`, `{"model": "98QM7L", "vendor": "TCL", "paired": true}`. Power commands reply with `{"power": true, "result": "on, reported by the TV"}`.

## Templates
`{{name}}` inserts a command param, `{{settings.host}}` a device setting, `{{state.power}}` the current state, and `{{item}}` the current item in a loop. Filters chain left to right:

| Filter | Effect |
|---|---|
| `number`, `round:1` | convert to a number, or round it |
| `clamp:-80:0` | keep the value within a range |
| `scale:0:100:-80:0` | map one range onto another |
| `map:PowerOn=on,*=off` | look up a value; `*` is the fallback |
| `bool:1:0` | turn true/false into text |
| `hex:2`, `pad:3` | hex with zero padding, or pad with zeros |
| `upper`, `lower`, `digits`, `default:x`, `json` | |
| `carry:slot:@state.old:ndiName,signal` | a copy of a list where each item takes the named fields from the item of another list with the same key |
| `split` / `split:;` | text cut into a list at each comma (or the separator given) |
| `pick:id,name` | a list with only the named fields of each item |
| `patch:id:@output:volumeDb:@volumeDb` | a copy of a list with one field of the matching item changed, for APIs that take a whole list back. Refuses if the list hasn't been read or has no such item |

A `[name]` inside a path is filled in first, so a state key that contains a param can be read: with `group` = `wall`, `{{state.groups.[group].slots}}` reads the state key `groups.wall.slots`.

An argument starting with `@` is read from the context instead of written literally: `clamp:@settings.min:100`, `default:@value.sourceError`.

**Commands that don't end a scene.** The panel marks a scene as on until somebody changes a device the scene set. Give a command `keepsScene: true` when using it shouldn't count as a change, as the volume and mute commands in `atlas-atmosphere.yaml` do.

**Read, change one value, send it all back.** Some devices only accept a whole list (the mosaic engine's sound outputs). Make a hidden command that reads the list into state with `parse`, then call it as the first step and send the patched list in the second, as `audio_volume` in `mosaic-engine.yaml` does. The read happens right before the write, so changes made elsewhere in the meantime are kept.

## Reading state
- `regex` uses named groups (`(?<zone>\d+)`), or `value` for the first group, and runs for every match in a message.
- `xmlTag: power-mode` reads the text inside that tag.
- `jsonPath: $.status.inputs[0].name` reads a value from JSON. `[*]` runs the rule once per item of a list, `[?kind=video]` keeps only the items whose field has that value, and `all: true` gives the rule every match as one list in `value`.

The `set` keys are templates too, so one rule can fill per-zone state: `"zones.{{zone}}.gain": "{{val}}"`. Declare state types under `state:`. Keys can use `*`, e.g. `"zones.*.mute": { type: boolean }`.

## Controls
Controls are listed under `controls:`. A `group` with `repeat: state.someList` draws its controls once per item, with `{{item.…}}` for that item. A group inside it can repeat a list of the item (`repeat: item.slots`); there, `{{parent.…}}` is the outer item. Any control can have `when: <state key or list>`: it is shown only while that value has something in it, so a control for a feature the device doesn't report stays hidden. `unless: settings.someSwitch` is the opposite: the control is hidden while that setting (or state value) is on, which lets one tick box on a device switch a group of controls off. `mosaic-engine.yaml` uses all three.

## Simulation
In simulation mode a device starts with the state under `simulator: state:`. To let devices of one type differ, name a setting with `by:` and list state per value under `states:`; a device whose value isn't listed gets the `""` entry. A command's `sets` also run in simulation. Where the real device would report a change itself (so the command has no `sets`), give the command `simulatorSets:` with the same shape: they are applied only to simulated devices, so the panel reacts like the real thing. `mosaic-engine.yaml` uses all of this: one simulated wall per canvas, and split, slot, content and background commands that change it.

## Capabilities
Capabilities connect your commands to features the rest of the system uses:
- `power`: wall cards, all-on/off, and group power
- `tuner`: TV guide tap-to-tune and favorites
- `volume`, `source`
- `layoutPresets`: video wall layouts

## Where a device connects from
Each device has a **location**: `server` (the control PC), or the id of a wall agent. With a wall agent, its connection is made from that wall PC, which is how you reach a TV on the wall's network, an iTach next to the wall, or an RS-232 device on the PC's COM port. Serial devices use the `serialPort` setting (e.g. `COM3`), plus `baudRate` (or `transport.baudRate`), and optionally `dataBits`, `parity` and `stopBits`.

## Converting the old config
```bash
npx tsx scripts/migrate-config.ts --system config/system.local.json --agent wall1=path/to/wall1/agent.json --agent wall2=...
```
This writes `data/site.json` and adds custom profiles for any learned IR codes. The server also does this automatically on first start if it finds an old-format config.
