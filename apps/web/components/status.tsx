'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { getAddress, type Hex } from 'viem';
import { bytesToHex, decodeRules, encodeRules, formatRules, hexToBytes, type Circuit, type Rule } from '@miter/core';
import { OutcomeCard } from './outcome';
import { readSpec, RulesView, SpecField, type SpecMode } from './spec-input';
import { BitStrip, CircuitRef, Hash, Notice, Pill, Row, Steps, type StepItem } from './ui';
import {
  breachOf, client, courtConfigured, declarationOf, declaredSpec, specArg, statusOf,
  type Breach, type CircuitStatus, type Declaration,
} from '@/lib/chain';
import { courtAbi } from '@/lib/courtAbi';
import { COURT } from '@/lib/env';
import { confirm, errMsg } from '@/lib/tx';
import { isRules, useMiter } from '@/lib/useMiter';
import { useWallet } from '@/lib/wallet';

type Declared = { kind: 'rules'; rules: Rule[] } | { kind: 'circuit'; cpu: Hex; id: bigint };

const MEANING: Record<CircuitStatus, string> = {
  Unspecified: 'The owner has not declared what this circuit should do, so integrators calling statusOf get Unspecified and should not rely on it.',
  Unbroken: 'The owner declared a spec and nobody has broken it. Integrators calling statusOf get Unbroken.',
  Broken: 'Someone proved an input that breaks the declared spec, and the contract checked it. Integrators calling statusOf get Broken and should stop.',
  Mutated: 'A netlist changed since the spec was declared (the TapeOut factory is not sealed). Integrators get Mutated and should stop.',
};

/** Miter's verdict on a circuit: declared spec, status, breach, and the actions that change it. */
export function CircuitStatusPanel({ c, owner }: { c: Circuit; owner: string | null }) {
  const [status, setStatus] = useState<CircuitStatus | null>(null);
  const [decl, setDecl] = useState<Declaration | null>(null);
  const [spec, setSpec] = useState<Declared | null>(null);
  const [breach, setBreach] = useState<Breach | null>(null);
  const [tick, setTick] = useState(0);
  const reload = () => setTick((t) => t + 1);

  useEffect(() => {
    if (!courtConfigured()) return;
    (async () => {
      const [s, d] = await Promise.all([statusOf(c.cpu, c.id), declarationOf(c.cpu, c.id)]);
      setStatus(s);
      setDecl(d);
      if (!d) return;
      const [ds, br] = await Promise.all([declaredSpec(c.cpu, c.id, d.atBlock), breachOf(c.cpu, c.id, d.specKey)]);
      setSpec(ds ? (ds.kind === 'rules' ? { kind: 'rules', rules: decodeRules(hexToBytes(ds.rules), c.nIn, c.nOut) } : ds) : null);
      setBreach(br);
    })().catch(() => setStatus(null));
  }, [c, tick]);

  if (!courtConfigured()) return null;
  return (
    <div className="flex flex-col gap-4">
      <div className="card flex flex-col gap-3 p-5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium">statusOf</span>
          {status ? <Pill status={status} /> : <span className="h-[22px] w-24 animate-pulse rounded-full bg-surface-2" />}
        </div>
        {status && <p className="text-sm text-muted">{MEANING[status]}</p>}
        {decl && spec && (
          <div className="flex flex-col gap-2 border-t border-line pt-3">
            <span className="label">Declared spec</span>
            {spec.kind === 'rules' ? (
              <RulesView rules={spec.rules} />
            ) : (
              <span className="text-sm">Must compute exactly what <CircuitRef cpu={spec.cpu} id={spec.id} /> computes.</span>
            )}
            <span className="text-xs text-muted">
              declared by <span className="font-mono">{decl.declaredBy.slice(0, 8)}…</span> in block <span className="font-mono tnum">{String(decl.atBlock)}</span>; it can never be changed
            </span>
          </div>
        )}
        {breach && status === 'Broken' && (
          <div className="flex flex-col gap-3 border-t border-line pt-3">
            <BitStrip label="Breaking input" sub={breach.input} hex={breach.input} n={c.nIn} />
            <span className="text-xs text-muted">
              {breach.bountyId > 0n ? <>found by a hunter who claimed <Link className="underline" href={`/bounty?id=${breach.bountyId}`}>bounty #{String(breach.bountyId)}</Link></> : 'reported for free, without a bounty'} in block <span className="font-mono tnum">{String(breach.atBlock)}</span>
            </span>
          </div>
        )}
        <div className="border-t border-line pt-3">
          <span className="label">One line for an integrator</span>
          <pre className="mt-1.5 overflow-x-auto rounded-ctl border border-line bg-surface-2 px-3 py-2 font-mono text-xs leading-relaxed text-fg">
{`require(miter.statusOf(${c.cpu.slice(0, 6)}…, ${c.id}) == MiterCourt.Status.Unbroken);`}
          </pre>
        </div>
      </div>

      {status === 'Unspecified' && <DeclarePanel c={c} owner={owner} onDone={reload} />}
      {status === 'Unbroken' && spec && <ReportPanel c={c} spec={spec} onDone={reload} />}
    </div>
  );
}

function DeclarePanel({ c, owner, onDone }: { c: Circuit; owner: string | null; onDone: () => void }) {
  const w = useWallet();
  const [mode, setMode] = useState<SpecMode>('rules');
  const [circuit, setCircuit] = useState('');
  const [rules, setRules] = useState('when in[0]=1 then out[0]=0');
  const [step, setStep] = useState<StepItem>({ key: 'declare', label: 'Declare the spec on-chain (once, forever)', state: 'idle' });
  const isOwner = Boolean(w.address && owner && getAddress(w.address) === getAddress(owner));
  const { spec, error } = readSpec(mode, circuit, rules);
  if (!isOwner) {
    return (
      <Notice>
        Only this circuit&apos;s owner can declare its spec.{owner ? <> The owner is <span className="font-mono">{owner.slice(0, 10)}…</span>; connect that wallet to declare.</> : null}
      </Notice>
    );
  }
  return (
    <div className="card flex flex-col gap-4 p-5">
      <span className="text-sm font-medium">Declare what this circuit should do</span>
      <SpecField mode={mode} setMode={setMode} circuit={circuit} setCircuit={setCircuit} rules={rules} setRules={setRules} error={error} />
      <Steps items={[step]} />
      <button
        className="btn-accent w-fit"
        disabled={!spec || step.state === 'active' || step.state === 'done'}
        onClick={async () => {
          if (!spec) return;
          try {
            await w.ensureChain();
            const wallet = w.wallet();
            const arg = isRules(spec)
              ? specArg({ kind: 'rules', rules: bytesToHex(encodeRules(spec.rules, c.nIn, c.nOut)) })
              : specArg({ kind: 'circuit', cpu: spec.cpu, id: spec.id });
            setStep((s) => ({ ...s, state: 'active', detail: 'Confirm in your wallet' }));
            const hash = await wallet.writeContract({ address: COURT as Hex, abi: courtAbi, functionName: 'declareSpec', args: [c.cpu, c.id, arg], chain: wallet.chain, account: wallet.account! });
            setStep((s) => ({ ...s, tx: hash, detail: 'Waiting for the receipt' }));
            await confirm(hash);
            setStep((s) => ({ ...s, state: 'done', detail: 'Declared. statusOf now reports Unbroken.' }));
            onDone();
          } catch (e) {
            setStep((s) => ({ ...s, state: 'error', detail: errMsg(e) }));
          }
        }}
      >
        Declare spec
      </button>
    </div>
  );
}

function ReportPanel({ c, spec, onDone }: { c: Circuit; spec: Declared; onDone: () => void }) {
  const w = useWallet();
  const miter = useMiter();
  const [steps, setSteps] = useState<StepItem[]>([
    { key: 'find', label: 'Search every input against the declared spec', state: 'idle' },
    { key: 'report', label: 'Report the breach (no stake, one transaction)', state: 'idle' },
    { key: 'verified', label: 'statusOf reads Broken on-chain', state: 'idle' },
  ]);
  const [input, setInput] = useState<Hex | null>(null);
  const set = (k: string, patch: Partial<StepItem>) => setSteps((s) => s.map((x) => (x.key === k ? { ...x, ...patch } : x)));

  async function find() {
    set('find', { state: 'active', detail: 'Running the miter' });
    const o = await miter.run({ cpu: c.cpu, id: c.id }, spec.kind === 'rules' ? { rules: spec.rules } : { cpu: spec.cpu, id: spec.id });
    if (!o) return set('find', { state: 'error', detail: miter.error ?? 'Solver failed' });
    if (o.verdict.kind === 'equivalent') return set('find', { state: 'done', detail: 'MiniSat proved no input breaks the declared spec' });
    setInput(o.input!);
    set('find', { state: 'done', detail: `input ${o.input} breaks it` });
  }

  async function report() {
    if (!input) return;
    let cur = 'report';
    try {
      if (!w.address) await w.connect();
      await w.ensureChain();
      const wallet = w.wallet();
      set('report', { state: 'active', detail: 'Confirm in your wallet' });
      const hash = await wallet.writeContract({ address: COURT as Hex, abi: courtAbi, functionName: 'report', args: [c.cpu, c.id, input], chain: wallet.chain, account: wallet.account! });
      set('report', { state: 'active', tx: hash, detail: 'The contract is calling eval() and checking the spec' });
      const r = await confirm(hash);
      set('report', { state: 'done', tx: hash, detail: `included in block ${r.blockNumber}` });
      cur = 'verified';
      const s = await statusOf(c.cpu, c.id);
      set('verified', s === 'Broken' ? { state: 'done', detail: 'Every integrator now sees Broken' } : { state: 'error', detail: `statusOf is ${s}` });
      onDone();
    } catch (e) {
      set(cur, { state: 'error', detail: errMsg(e) });
    }
  }

  const done = steps[2].state === 'done';
  return (
    <div className="flex flex-col gap-4">
      <div className="card flex flex-col gap-4 p-5">
        <div className="flex items-center justify-between">
          <span className="text-sm font-medium">Break it</span>
          <span className="text-xs text-muted">free to check · one transaction to report</span>
        </div>
        <Steps items={steps} />
        {!done && (
          <div className="flex flex-wrap gap-2 border-t border-line pt-4">
            {!input && <button className="btn-primary" disabled={miter.running} onClick={find}>{miter.running ? 'Solving…' : 'Find a breaking input'}</button>}
            {input && <button className="btn-accent" onClick={report}>Report breach</button>}
          </div>
        )}
      </div>
      {miter.outcome && !done && <OutcomeCard o={miter.outcome} />}
    </div>
  );
}

export const declaredText = (s: Declared) => (s.kind === 'rules' ? formatRules(s.rules) : `${s.cpu}:${s.id}`);
