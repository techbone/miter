'use client';
import { formatRule, parseRules, type Rule } from '@miter/core';
import { parseRef, type SpecInput } from '@/lib/useMiter';

export type SpecMode = 'circuit' | 'rules';

/** Parses the spec form's text into a SpecInput, or an error to show under the field. */
export function readSpec(mode: SpecMode, circuit: string, rules: string): { spec: SpecInput | null; error: string | null } {
  if (mode === 'circuit') {
    const r = parseRef(circuit);
    return { spec: r, error: r ? null : 'Use the form 0x…processor:circuitId' };
  }
  try {
    return { spec: { rules: parseRules(rules) as Rule[] }, error: null };
  } catch (e: any) {
    return { spec: null, error: e.message };
  }
}

/** The "what should it do" half of a form: another circuit, or rules. */
export function SpecField(props: {
  mode: SpecMode;
  setMode: (m: SpecMode) => void;
  circuit: string;
  setCircuit: (v: string) => void;
  rules: string;
  setRules: (v: string) => void;
  error: string | null;
}) {
  const { mode, setMode } = props;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="label">Spec</span>
        <div className="seg" role="group" aria-label="Spec kind">
          <button type="button" aria-pressed={mode === 'circuit'} onClick={() => setMode('circuit')}>Another circuit</button>
          <button type="button" aria-pressed={mode === 'rules'} onClick={() => setMode('rules')}>Rules</button>
        </div>
      </div>
      {mode === 'circuit' ? (
        <>
          <input className="input" value={props.circuit} onChange={(e) => props.setCircuit(e.target.value)} spellCheck={false} placeholder="0x…processor:circuitId" />
          <span className="text-xs text-muted">The target must give the same output as this circuit on every input.</span>
        </>
      ) : (
        <>
          <textarea className="textarea" rows={4} value={props.rules} onChange={(e) => props.setRules(e.target.value)} spellCheck={false} />
          <span className="text-xs text-muted">
            One rule per line: <span className="font-mono">when in[0]=1 then out[0]=0</span> or <span className="font-mono">always out[2]=1</span>. Bits count from 0, LSB first.
          </span>
        </>
      )}
      {props.error && <span className="text-sm text-broken">{props.error}</span>}
    </div>
  );
}

/** A property spec as a numbered list, in the same text form people type. */
export function RulesView({ rules, broken }: { rules: Rule[]; broken?: number }) {
  return (
    <ol className="card flex flex-col divide-y divide-line">
      {rules.map((r, i) => (
        <li key={i} className="flex gap-3 px-4 py-2 font-mono text-sm">
          <span className="tnum text-muted">{String(i + 1).padStart(2, '0')}</span>
          <span className={broken === i ? 'text-broken' : 'text-fg'}>{formatRule(r)}</span>
        </li>
      ))}
    </ol>
  );
}
