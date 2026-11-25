'use client';
import Link from 'next/link';
import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { ArrowRight, Play } from 'lucide-react';
import { OutcomeCard } from '@/components/outcome';
import { readSpec, SpecField, type SpecMode } from '@/components/spec-input';
import { Notice, Steps } from '@/components/ui';
import { parseRef, useMiter } from '@/lib/useMiter';
import { GUARD } from '@/lib/env';

const AND_RULE = 'when in[0]=1, in[1]=1 then out[0]=0';
const GUARD_RULES = '# paused: every withdrawal is denied\nwhen in[0]=1 then out[0]=0\n# 4 units or more: denied\nwhen in[3]=1 then out[0]=0';

interface Preset { label: string; note: string; target: string; mode: SpecMode; spec: string }
const PRESETS: Preset[] = [
  ...(GUARD ? [{ label: 'Withdraw guard vs its spec', note: 'an off-by-one, taped out by us', target: GUARD, mode: 'rules' as const, spec: GUARD_RULES }] : []),
  { label: 'AND vs NAND', note: 'complements: every input breaks them', target: '0x87BFCa3494Aa228fF589ab9B642143A5e8c8F9a6:3522', mode: 'circuit', spec: '0x60918C204F3c94630D3D793738Fc36293c8405D6:1010' },
  { label: 'AND vs a rule', note: AND_RULE, target: '0x87BFCa3494Aa228fF589ab9B642143A5e8c8F9a6:3522', mode: 'rules', spec: AND_RULE },
  { label: 'Two copies of one NAND', note: 'byte-identical netlists', target: '0x87BFCa3494Aa228fF589ab9B642143A5e8c8F9a6:2054', mode: 'circuit', spec: '0x60918C204F3c94630D3D793738Fc36293c8405D6:1010' },
  { label: '8-bit adders, two processors', note: '17→9 circuits, 140 gates each', target: '0x69F663931209096037474d7C20402232E5C762cA:717', mode: 'circuit', spec: '0x4f3B708af365B8f339Dd35a8985Ffe06c2553400:27' },
];

function Hunt() {
  const params = useSearchParams();
  const first = PRESETS.find((p) => p.mode === 'circuit')!;
  const [target, setTarget] = useState(params.get('target') ?? first.target);
  const [mode, setMode] = useState<SpecMode>(params.get('rules') ? 'rules' : 'circuit');
  const [circuit, setCircuit] = useState(params.get('spec') ?? first.spec);
  const [rules, setRules] = useState(params.get('rules') ?? AND_RULE);
  const { steps, outcome, error, running, run } = useMiter();
  const t = parseRef(target);
  const { spec, error: specError } = readSpec(mode, circuit, rules);

  const go = (tt = target, m = mode, c = circuit, r = rules) => {
    const a = parseRef(tt);
    const s = readSpec(m, c, r).spec;
    if (!a || !s) return;
    // Update the shareable URL without a Next navigation (which would remount and drop run state).
    const q = m === 'circuit' ? `spec=${c.trim()}` : `rules=${encodeURIComponent(r)}`;
    window.history.replaceState(null, '', `/hunt/?target=${a.cpu}:${a.id}&${q}`);
    run(a, s);
  };

  useEffect(() => {
    if (params.get('target') && (params.get('spec') || params.get('rules'))) go();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const newHref = outcome
    ? `/new?target=${outcome.target.cpu}:${outcome.target.id}&${outcome.spec ? `spec=${outcome.spec.cpu}:${outcome.spec.id}` : `rules=${encodeURIComponent(rules)}`}`
    : '/new';

  return (
    <div className="flex flex-col gap-8">
      <header className="flex max-w-[640px] flex-col gap-2">
        <span className="eyebrow">Hunt</span>
        <h1 className="text-xl font-semibold tracking-[-0.02em]">Does this circuit do what it claims?</h1>
        <p className="text-md text-muted">
          Check a target against another circuit with the same pins, or against rules about its bits. Miter loads the netlists from X Layer,
          checks its simulator against the real processors, then has MiniSat search every possible input. Nothing is sent, and it costs nothing.
        </p>
      </header>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="flex flex-col gap-4">
          <div className="card flex flex-col gap-4 p-5">
            <label className="flex flex-col gap-1.5">
              <span className="label">Target circuit <span className="text-muted/70">(processor:id)</span></span>
              <input className="input" value={target} onChange={(e) => setTarget(e.target.value)} spellCheck={false} />
              {!t && <span className="text-sm text-broken">Use the form 0x…processor:circuitId</span>}
            </label>
            <SpecField mode={mode} setMode={setMode} circuit={circuit} setCircuit={setCircuit} rules={rules} setRules={setRules} error={specError} />
            <div className="flex flex-wrap items-center gap-3">
              <button className="btn-primary" disabled={!t || !spec || running} onClick={() => go()}>
                <Play size={14} strokeWidth={1.5} /> {running ? 'Running…' : 'Run miter'}
              </button>
            </div>
            <div className="flex flex-col gap-1.5 border-t border-line pt-4">
              <span className="label">Live examples</span>
              <div className="flex flex-wrap gap-2">
                {PRESETS.map((p) => (
                  <button
                    key={p.label}
                    className="btn-ghost h-auto flex-col items-start gap-0 py-1.5 text-left"
                    onClick={() => {
                      setTarget(p.target);
                      setMode(p.mode);
                      if (p.mode === 'circuit') setCircuit(p.spec); else setRules(p.spec);
                      go(p.target, p.mode, p.mode === 'circuit' ? p.spec : circuit, p.mode === 'rules' ? p.spec : rules);
                    }}
                    disabled={running}
                  >
                    <span>{p.label}</span>
                    <span className="max-w-[260px] truncate font-normal text-xs text-muted">{p.note}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>

          {outcome && <OutcomeCard o={outcome} />}
          {outcome?.verdict.kind === 'counterexample' && (
            <Notice tone="accent">
              This input would win any open bounty on this {outcome.spec ? 'pair' : 'spec'}.{' '}
              <Link className="underline" href={newHref}>Open one</Link>{' '}
              or find it on the <Link className="underline" href="/">bounty board</Link> <ArrowRight className="inline" size={12} />
            </Notice>
          )}
        </div>

        <aside className="card h-fit p-5">
          <div className="mb-4 flex items-center justify-between">
            <span className="text-sm font-medium">Run</span>
            {error && <span className="text-xs text-broken">stopped</span>}
          </div>
          <Steps items={steps} />
        </aside>
      </div>
    </div>
  );
}

export default function HuntPage() {
  return (
    <Suspense>
      <Hunt />
    </Suspense>
  );
}
