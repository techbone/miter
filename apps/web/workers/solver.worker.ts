/// <reference lib="webworker" />
import { buildEquivalenceMiter, buildPropertyMiter, mapResolver, runMiter, type Circuit, type Rule } from '@miter/core';

export interface SolveRequest {
  target: Circuit;
  spec?: Circuit; // equivalence
  rules?: Rule[]; // property
  deps: Circuit[];
}

self.onmessage = (ev: MessageEvent<SolveRequest>) => {
  try {
    const { target, spec, rules, deps } = ev.data;
    const map = new Map<string, Circuit>();
    for (const c of [...deps, target, ...(spec ? [spec] : [])]) map.set(c.key, c);
    const t0 = performance.now();
    const problem = spec ? buildEquivalenceMiter(target, spec, mapResolver(map)) : buildPropertyMiter(target, rules!, mapResolver(map));
    const encodeMs = performance.now() - t0;
    const verdict = runMiter(problem);
    (self as any).postMessage({ ok: true, verdict, encodeMs });
  } catch (e: any) {
    (self as any).postMessage({ ok: false, error: e?.message ?? String(e) });
  }
};
