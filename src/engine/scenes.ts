import type { StateStore } from "../state.ts";
import type { DeviceManager } from "./device-manager.ts";
import type { ProfileLibrary } from "./profiles.ts";
import type { Site } from "./site.ts";

export interface SceneResult {
  scene: string;
  ok: boolean;
  errors: string[];
}

/**
 * Runs scenes built in the admin UI. A failing step is logged and skipped, so
 * one offline device doesn't stop the wall turning on or the boxes tuning.
 */
export class EngineSceneRunner {
  private running = false;
  /** What the scene marked as on set: every command it sent, by device. */
  private set = new Map<string, Set<string>>();

  constructor(private getSite: () => Site, private devices: DeviceManager, private state: StateStore) {
    devices.onCommand = (...sent) => this.changed(...sent);
  }

  /**
   * Somebody used a device. When it is one the scene set, and not just to repeat what the scene
   * asked for, the venue is no longer as the scene left it, so the scene stops showing as on.
   */
  private changed(device: string, command: string, params: Record<string, unknown>, ok: boolean) {
    // Also what failed: a TV that was slow to wake is only being finished when somebody presses On again.
    if (this.running) return void this.remember(device, command, params);
    if (!ok) return;
    const sent = this.set.get(device);
    if (!this.state.state.activeScene || !sent || sent.has(key(command, params))) return;
    if (this.devices.find(device)?.profile.commands[command]?.keepsScene) return;
    this.state.update((s) => void delete s.activeScene);
  }

  private remember(device: string, command: string, params: Record<string, unknown>) {
    if (!this.set.has(device)) this.set.set(device, new Set());
    this.set.get(device)!.add(key(command, params));
  }

  async run(id: string): Promise<SceneResult> {
    const scene = this.getSite().scenes.find((s) => s.id === id);
    if (!scene) throw new Error(`Unknown scene "${id}"`);
    if (this.running) throw new Error("Another scene is already running");

    this.running = true;
    this.set.clear();
    this.state.update((s) => {
      s.busy = true;
      delete s.activeScene; // until this one is done, none is
    });
    const errors: string[] = [];
    try {
      for (const [i, step] of scene.steps.entries()) {
        try {
          if (step.type === "delay") {
            await new Promise((r) => setTimeout(r, step.ms));
          } else if (step.type === "command") {
            if (step.group) await this.devices.executeGroup(step.group, step.command, step.params);
            else await this.devices.execute(step.device!, step.command, step.params);
          } else {
            await this.waitFor(step.device, step.state, step.equals, step.timeoutMs);
          }
        } catch (err) {
          const msg = `step ${i + 1} (${step.type}): ${err instanceof Error ? err.message : err}`;
          console.warn(`[scene ${id}] ${msg}`);
          errors.push(msg);
        }
      }
    } finally {
      this.running = false;
      this.state.update((s) => {
        s.busy = false;
        s.activeScene = id;
      });
    }
    return { scene: id, ok: errors.length === 0, errors };
  }

  private waitFor(device: string, key: string, equals: unknown, timeoutMs: number) {
    const matches = () => String(this.state.state.devices[device]?.state[key]) === String(equals);
    if (matches()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const onChange = () => {
        if (!matches()) return;
        cleanup();
        resolve();
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`timed out waiting for ${device} ${key} = ${equals}`));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.state.off("change", onChange);
      };
      this.state.on("change", onChange);
    });
  }
}

/** A command with its values, the same whatever order or type (5 or "5") they came in. */
const key = (command: string, params: Record<string, unknown>) =>
  `${command} ${JSON.stringify(Object.entries(params).map(([k, v]) => [k, String(v)]).sort(([a], [b]) => (a < b ? -1 : 1)))}`;

/**
 * Whether the panel asks for this scene to be held, like its "All off" buttons. The admin can say;
 * until they do, it is held when it turns something off and turns nothing on, as a closing scene does.
 */
export function heldScene(scene: Site["scenes"][number], site: Site, profiles: ProfileLibrary): boolean {
  if (scene.hold !== undefined) return scene.hold;
  const uses = (action: "on" | "off") =>
    scene.steps.some((step) => {
      if (step.type !== "command") return false;
      const ids = step.group ? site.groups.find((g) => g.id === step.group)?.devices ?? [] : [step.device];
      return ids.some((id) => {
        const power = profiles.get(site.devices.find((d) => d.id === id)?.profile ?? "")?.capabilities.power;
        return power?.[action] === step.command;
      });
    });
  return uses("off") && !uses("on");
}
