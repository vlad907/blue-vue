import type { Site } from "../engine/site.ts";

export type EnginePicture = { waiting: true } | { jpeg: Buffer; signal: string };

/** What a stream shows right now, asked of the mosaic engine that sees it. Errors carry the HTTP status to answer with. */
export async function enginePicture(site: Site, mosaicId: string, stream: string): Promise<EnginePicture> {
  const fail = (message: string, statusCode = 502) => Object.assign(new Error(message), { statusCode });
  const mosaic = site.devices.find((d) => d.id === mosaicId);
  const host = String(mosaic?.settings.host ?? "");
  if (!host) throw fail("The mosaic engine for this preview isn't set up", 404);
  let res: Response;
  try {
    res = await fetch(`http://${host}:${Number(mosaic!.settings.port ?? 8090)}/api/streams/preview.jpg?name=${encodeURIComponent(stream)}`, { signal: AbortSignal.timeout(4000) });
  } catch {
    throw fail("No answer from the mosaic engine");
  }
  if (res.status === 202) return { waiting: true };
  if (res.status === 404) throw fail("This mosaic engine is too old to show stream previews. Update it.");
  if (!res.ok) throw fail(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `The mosaic engine answered ${res.status}`);
  return { signal: res.headers.get("x-signal") ?? "ok", jpeg: Buffer.from(await res.arrayBuffer()) };
}
