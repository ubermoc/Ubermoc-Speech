// Copyright (c) 2026 ubermoc. All rights reserved.
// Proprietary and confidential. No licence is granted to copy, modify, redistribute, sublicense,
// train or fine-tune machine-learning models on, or otherwise reuse this file, in whole or in part,
// except as stated in the LICENSE file. Provenance id: ubermoc-speech/8fb7b6c1-05a7-4b68-908f-9d76c129be5c
// One calling surface for both Decky Loader generations.
//  * Decky 3: the loader's own API (what @decky/api wraps), with backend events.
//  * Decky 2.x (stable): `serverApi.callPluginMethod`, which sends named arguments, so every call goes
//    through the backend's `call_method(method, args)`; backend events don't exist, so a long poll
//    (`poll_events`) stands in for them.
// @decky/api itself is not imported: it throws at load time when the Decky 3 loader isn't there.

const PLUGIN_NAME = "Ubermoc Speech";

interface V3Api {
  callable: (route: string) => (...args: unknown[]) => Promise<unknown>;
  addEventListener: (name: string, cb: (...a: unknown[]) => void) => unknown;
  removeEventListener: (name: string, cb: unknown) => void;
}
interface LegacyApi {
  callPluginMethod: (method: string, args: object) => Promise<{ success: boolean; result: unknown }>;
}

let v3: V3Api | null | undefined;
function v3Api(): V3Api | null {
  if (v3 !== undefined) return v3;
  v3 = null;
  const init = (window as unknown as {
    __DECKY_SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED_deckyLoaderAPIInit?: {
      connect: (version: number, name: string) => V3Api;
    };
  }).__DECKY_SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED_deckyLoaderAPIInit;
  if (init) {
    try {
      v3 = init.connect(1, PLUGIN_NAME);
    } catch {
      v3 = null;
    }
  }
  return v3;
}

let legacy: LegacyApi | null = null;
/** definePlugin's argument on Decky 2.x. Call first thing inside definePlugin. */
export function setServerApi(api: unknown): void {
  const a = api as LegacyApi | undefined;
  if (a && typeof a.callPluginMethod === "function") legacy = a;
}
/** True when running on the older (stable 2.x) loader. */
export const isLegacyDecky = (): boolean => !v3Api();

export function callable<A extends unknown[], R>(name: string): (...args: A) => Promise<R> {
  let fn: ((...a: unknown[]) => Promise<unknown>) | null = null;
  return async (...args: A) => {
    const api = v3Api();
    if (api) {
      fn ??= api.callable(name);
      return (await fn(...args)) as R;
    }
    if (!legacy) throw new Error("Decky's plugin API isn't available.");
    const res = await legacy.callPluginMethod("call_method", { method: name, args });
    if (!res.success) throw new Error(String(res.result));
    return res.result as R;
  };
}

// ---------- events ----------
type Handler = (payload: unknown) => void;
const handlers = new Map<string, Set<Handler>>();
const v3Tokens = new Map<Handler, unknown>();
let polling = false;
const pollEvents = callable<[number], { seq: number; events: { seq: number; name: string; data: unknown }[] }>(
  "poll_events",
);

async function pollLoop(): Promise<void> {
  let seq = 0;
  while (polling) {
    try {
      const r = await pollEvents(seq);
      seq = r.seq;
      for (const e of r.events) handlers.get(e.name)?.forEach((h) => { try { h(e.data); } catch { /* keep going */ } });
    } catch {
      await new Promise((res) => setTimeout(res, 1000));
    }
  }
}

export function addEventListener(name: string, cb: Handler): void {
  const api = v3Api();
  if (api) {
    v3Tokens.set(cb, api.addEventListener(name, cb as (...a: unknown[]) => void));
    return;
  }
  if (!handlers.has(name)) handlers.set(name, new Set());
  handlers.get(name)!.add(cb);
  if (!polling) {
    polling = true;
    void pollLoop();
  }
}

export function removeEventListener(name: string, cb: Handler): void {
  const api = v3Api();
  if (api) {
    api.removeEventListener(name, v3Tokens.get(cb) ?? cb);
    v3Tokens.delete(cb);
    return;
  }
  handlers.get(name)?.delete(cb);
  if ([...handlers.values()].every((s) => s.size === 0)) polling = false;
}
