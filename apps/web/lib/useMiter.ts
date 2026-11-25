'use client';
import { useCallback, useState } from 'react';
import {
  bytesToHex, evaluate, evalOnChain, mapResolver, violatedRule, type Circuit, type Hex, type MiterVerdict, type Rule,
} from '@miter/core';
import { circuitCache, depsOf, getCircuit, tapeClient } from './chain';
import { solveInWorker } from './solver';
import type { StepItem } from '@/components/ui';

export interface CircuitAddr { cpu: Hex; id: bigint }
/** What a target is checked against: another circuit (equivalence) or rules (property). */
export type SpecInput = CircuitAddr | { rules: Rule[] };
export const isRules = (s: SpecInput): s is { rules: Rule[] } => 'rules' in s;

export function parseRef(s: string): CircuitAddr | null {
  const m = s.trim().match(/^(0x[0-9a-fA-F]{40})\s*[:#/ ]\s*(\d+)$/);
  return m ? { cpu: m[1] as Hex, id: BigInt(m[2]) } : null;
}

export interface MiterOutcome {
  target: Circuit;
  spec?: Circuit; // equivalence
  rules?: Rule[]; // property
  verdict: MiterVerdict;
  /** for counterexamples: outputs from the live processors */
  targetOut?: Hex;
  /** the spec circuit's output, or the output the broken rule demanded */
  specOut?: Hex;
  ruleIndex?: number;
  input?: Hex;
}

const KEYS = ['load', 'verify', 'solve', 'confirm'] as const;
const LABELS = (rules: boolean): Record<(typeof KEYS)[number], string> => ({
  load: rules ? 'Load the netlist from X Layer' : 'Load both netlists from X Layer',
  verify: 'Check our simulator against the processors',
  solve: 'Search every input with MiniSat',
  confirm: 'Confirm the result on the live processors',
});
const initial = (rules = false): StepItem[] => KEYS.map((k) => ({ key: k, label: LABELS(rules)[k], state: 'idle' }));

function vectors(nIn: number, max = 8): Uint8Array[] {
  const n = Math.ceil(nIn / 8);
  if (nIn <= 3) return Array.from({ length: 2 ** nIn }, (_, x) => Uint8Array.of(x));
  return Array.from({ length: max }, () => crypto.getRandomValues(new Uint8Array(n)));
}

export function useMiter() {
  const [steps, setSteps] = useState<StepItem[]>(initial);
  const [outcome, setOutcome] = useState<MiterOutcome | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);

  const set = (key: string, patch: Partial<StepItem>) => setSteps((s) => s.map((x) => (x.key === key ? { ...x, ...patch } : x)));

  const run = useCallback(async (t: CircuitAddr, s: SpecInput): Promise<MiterOutcome | null> => {
    const prop = isRules(s);
    setSteps(initial(prop));
    setOutcome(null);
    setError(null);
    setRunning(true);
    let current = 'load';
    try {
      set('load', { state: 'active' });
      const [target, spec] = await Promise.all([getCircuit(t.cpu, t.id), prop ? undefined : getCircuit(s.cpu, s.id)]);
      const deps = new Set([...depsOf(target), ...(spec ? depsOf(spec) : [])].map((c) => c.key)).size;
      const refs = deps ? ` · ${deps} referenced circuits` : '';
      set('load', {
        state: 'done',
        detail: spec
          ? `target ${target.nIn}→${target.nOut}, ${target.gateCount} gates · spec ${spec.nIn}→${spec.nOut}, ${spec.gateCount} gates${refs}`
          : `${target.nIn}→${target.nOut}, ${target.gateCount} gates${refs} · ${(s as { rules: Rule[] }).rules.length} rules`,
      });
      if (spec && (target.nIn !== spec.nIn || target.nOut !== spec.nOut))
        throw new Error(`Pin counts differ (${target.nIn}→${target.nOut} vs ${spec.nIn}→${spec.nOut}), so these circuits can't be compared.`);
      if (prop) {
        for (const r of s.rules) {
          for (const i of r.when.keys()) if (i >= target.nIn) throw new Error(`A rule uses in[${i}], but the circuit has ${target.nIn} inputs.`);
          for (const i of r.then.keys()) if (i >= target.nOut) throw new Error(`A rule uses out[${i}], but the circuit has ${target.nOut} outputs.`);
        }
      }
      if (target.nState || spec?.nState)
        throw new Error('This circuit has LATCH state. Stateful bounties arrive in M3 (bounded unrolling via step).');

      current = 'verify';
      set('verify', { state: 'active' });
      const resolve = mapResolver(circuitCache);
      let n = 0;
      for (const v of vectors(target.nIn)) {
        for (const c of spec ? [target, spec] : [target]) {
          const [mine, theirs] = [evaluate(c, v, resolve), await evalOnChain(tapeClient, c.cpu, c.id, v)];
          if (bytesToHex(mine) !== bytesToHex(theirs)) throw new Error(`Simulator disagrees with ${c.key} on input ${bytesToHex(v)}. Refusing to trust the solver.`);
          n++;
        }
      }
      set('verify', { state: 'done', detail: `${n}/${n} evaluations match eval() on the processors` });

      current = 'solve';
      set('solve', { state: 'active', detail: 'running in a Web Worker' });
      const { verdict, encodeMs } = await solveInWorker(target, spec ? { circuit: spec } : { rules: (s as { rules: Rule[] }).rules });
      const cnf = `${verdict.stats.vars.toLocaleString()} vars · ${verdict.stats.clauses.toLocaleString()} clauses`;
      const rules = prop ? s.rules : undefined;
      if (verdict.kind === 'equivalent') {
        const none = spec ? 'no input can separate them' : 'every rule holds on every input';
        set('solve', {
          state: 'done',
          detail: verdict.how === 'structural' ? `Settled structurally (${cnf}); ${none}` : `UNSAT in ${(verdict.ms + encodeMs).toFixed(1)} ms (${cnf}); ${none}`,
        });
        set('confirm', { state: 'skipped', detail: spec ? 'Nothing to confirm: the circuits are equivalent' : 'Nothing to confirm: the spec holds' });
        const o = { target, spec, rules, verdict };
        setOutcome(o);
        return o;
      }
      set('solve', { state: 'done', detail: `${spec ? 'Counterexample' : 'Breaking input'} in ${(verdict.ms + encodeMs).toFixed(1)} ms (${cnf})` });

      current = 'confirm';
      set('confirm', { state: 'active' });
      const to = await evalOnChain(tapeClient, target.cpu, target.id, verdict.input);
      let o: MiterOutcome;
      if (spec) {
        const so = await evalOnChain(tapeClient, spec.cpu, spec.id, verdict.input);
        if (bytesToHex(to) === bytesToHex(so)) throw new Error('The processors agree on the solver input. This should never happen; please report it.');
        o = { target, spec, verdict, input: bytesToHex(verdict.input), targetOut: bytesToHex(to), specOut: bytesToHex(so) };
        set('confirm', { state: 'done', detail: `eval() returns ${o.targetOut} vs ${o.specOut}` });
      } else {
        const hit = violatedRule(rules!, verdict.input, to);
        if (!hit) throw new Error('The processor output meets every rule on the solver input. This should never happen; please report it.');
        o = { target, rules, verdict, input: bytesToHex(verdict.input), targetOut: bytesToHex(to), specOut: bytesToHex(hit.demanded), ruleIndex: hit.index };
        set('confirm', { state: 'done', detail: `eval() returns ${o.targetOut}; rule ${hit.index + 1} demands ${o.specOut}` });
      }
      setOutcome(o);
      return o;
    } catch (e: any) {
      set(current, { state: 'error', detail: e?.shortMessage ?? e?.message ?? String(e) });
      setError(e?.shortMessage ?? e?.message ?? String(e));
      return null;
    } finally {
      setRunning(false);
    }
  }, []);

  return { steps, outcome, error, running, run };
}
