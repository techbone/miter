'use client';
import type { Circuit, MiterVerdict, Rule } from '@miter/core';
import { depsOf } from './chain';

export interface SolveOutcome {
  verdict: MiterVerdict;
  encodeMs: number;
}

/** Runs the miter (equivalence or property) in a Web Worker so MiniSat never blocks the UI. */
export function solveInWorker(target: Circuit, spec: { circuit: Circuit } | { rules: Rule[] }, timeoutMs = 60_000): Promise<SolveOutcome> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../workers/solver.worker.ts', import.meta.url));
    const timer = setTimeout(() => {
      worker.terminate();
      reject(new Error(`Solver stopped after ${timeoutMs / 1000}s without an answer.`));
    }, timeoutMs);
    worker.onmessage = (ev) => {
      clearTimeout(timer);
      worker.terminate();
      if (ev.data.ok) resolve({ verdict: ev.data.verdict, encodeMs: ev.data.encodeMs });
      else reject(new Error(ev.data.error));
    };
    worker.onerror = (e) => {
      clearTimeout(timer);
      worker.terminate();
      reject(new Error(e.message || 'Solver worker crashed.'));
    };
    const circuits = 'circuit' in spec ? [target, spec.circuit] : [target];
    const deps = [...new Map(circuits.flatMap(depsOf).map((c) => [c.key, c])).values()];
    worker.postMessage('circuit' in spec ? { target, spec: spec.circuit, deps } : { target, rules: spec.rules, deps });
  });
}
