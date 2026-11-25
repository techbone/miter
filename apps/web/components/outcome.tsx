'use client';
import { formatRule } from '@miter/core';
import { BitStrip, CircuitRef, Pill } from './ui';
import type { MiterOutcome } from '@/lib/useMiter';
import { inputSpace } from '@/lib/format';

/** Renders a miter result: the breaking input and both outputs, or the verdict that none exists. */
export function OutcomeCard({ o }: { o: MiterOutcome }) {
  const { target, spec, verdict } = o;
  if (verdict.kind === 'equivalent') {
    return (
      <div className="card flex flex-col gap-2 p-5">
        <div className="flex items-center gap-2">
          <Pill status="Equivalent" label={spec ? 'Equivalent' : 'Spec holds'} />
          <span className="text-sm text-muted">{verdict.how === 'structural' ? 'settled by structural hashing' : 'proved by MiniSat (UNSAT)'}</span>
        </div>
        <p className="text-md">
          {spec ? (
            <>No input separates <CircuitRef cpu={target.cpu} id={target.id} /> from <CircuitRef cpu={spec.cpu} id={spec.id} />. All {inputSpace(target.nIn)} inputs give the same output.</>
          ) : (
            <><CircuitRef cpu={target.cpu} id={target.id} /> meets every rule on all {inputSpace(target.nIn)} inputs.</>
          )}
        </p>
      </div>
    );
  }
  return (
    <div className="card flex flex-col gap-5 p-5">
      <div className="flex flex-wrap items-center gap-2">
        <Pill status="Broken" label={spec ? 'Counterexample' : 'Breaking input'} />
        <span className="text-sm text-muted">
          {spec ? 'The live processors disagree on this input, so the contract can check it by itself.' : 'The live processor breaks a rule on this input, so the contract can check it by itself.'}
        </span>
      </div>
      <BitStrip label="Input" sub={`${target.nIn} bits · ${o.input}`} hex={o.input!} n={target.nIn} />
      <div className="flex flex-col gap-3 border-t border-line pt-4">
        <BitStrip label="Target out" sub={<CircuitRef cpu={target.cpu} id={target.id} className="text-xs" />} hex={o.targetOut!} n={target.nOut} against={o.specOut} />
        {spec ? (
          <BitStrip label="Spec out" sub={<CircuitRef cpu={spec.cpu} id={spec.id} className="text-xs" />} hex={o.specOut!} n={spec.nOut} against={o.targetOut} />
        ) : (
          <BitStrip label="Rule demands" sub={`rule ${o.ruleIndex! + 1}`} hex={o.specOut!} n={target.nOut} against={o.targetOut} />
        )}
      </div>
      {o.rules && o.ruleIndex !== undefined && (
        <div className="border-t border-line pt-3 font-mono text-sm text-muted">
          <span className="text-broken">✕</span> {formatRule(o.rules[o.ruleIndex])}
        </div>
      )}
    </div>
  );
}
