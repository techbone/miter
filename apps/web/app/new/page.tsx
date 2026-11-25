'use client';
import Link from 'next/link';
import { Suspense, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { decodeEventLog, erc20Abi, parseUnits, zeroAddress, type Hex } from 'viem';
import { bytesToHex, encodeRules, formatRules } from '@miter/core';
import { OutcomeCard } from '@/components/outcome';
import { readSpec, SpecField, type SpecMode } from '@/components/spec-input';
import { Notice, Steps, tokenMeta, type StepItem } from '@/components/ui';
import { client, courtConfigured, getCircuit, specArg } from '@/lib/chain';
import { courtAbi } from '@/lib/courtAbi';
import { COURT, USDT0 } from '@/lib/env';
import { confirm, errMsg } from '@/lib/tx';
import { isRules, parseRef, useMiter } from '@/lib/useMiter';
import { useWallet } from '@/lib/wallet';

const txSteps = (token: Hex): StepItem[] => [
  { key: 'wallet', label: 'Connect a wallet on X Layer', state: 'idle' },
  ...(token === zeroAddress ? [] : [{ key: 'approve', label: `Let MiterCourt take the ${tokenMeta(token).symbol} stake`, state: 'idle' as const }]),
  { key: 'open', label: 'Escrow the stake and pin the netlists', state: 'idle' },
  { key: 'confirm', label: 'Confirmed on-chain', state: 'idle' },
];

function NewBounty() {
  const p = useSearchParams();
  const [target, setTarget] = useState(p.get('target') ?? '');
  const [mode, setMode] = useState<SpecMode>(p.get('rules') ? 'rules' : 'circuit');
  const [circuit, setCircuit] = useState(p.get('spec') ?? '');
  const [rules, setRules] = useState(p.get('rules') ?? 'when in[0]=1 then out[0]=0');
  const [token, setToken] = useState<Hex>(zeroAddress);
  const [stake, setStake] = useState('0.001');
  const [hours, setHours] = useState('72');
  const miter = useMiter();
  const w = useWallet();
  const [steps, setSteps] = useState<StepItem[]>(() => txSteps(zeroAddress));
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<bigint | null>(null);
  const set = (k: string, patch: Partial<StepItem>) => setSteps((s) => s.map((x) => (x.key === k ? { ...x, ...patch } : x)));

  const meta = tokenMeta(token);
  const t = parseRef(target);
  const { spec, error: specError } = readSpec(mode, circuit, rules);
  let amount: bigint | null = null;
  try { amount = parseUnits(stake, meta.decimals); } catch { amount = null; }
  const h = Number(hours);
  const valid = Boolean(t && spec && amount && amount > 0n && h >= 0.25 && h <= 24 * 365);
  const o = miter.outcome;
  const checked = Boolean(
    o && t && spec && o.target.key === `${t.cpu.toLowerCase()}:${t.id}` &&
      (isRules(spec) ? o.rules && formatRules(o.rules) === formatRules(spec.rules) : o.spec?.key === `${spec.cpu.toLowerCase()}:${spec.id}`),
  );

  function pickToken(next: Hex) {
    setToken(next);
    setStake(next === zeroAddress ? '0.001' : '1');
    setSteps(txSteps(next));
  }

  async function submit() {
    if (!t || !spec || !amount) return;
    setBusy(true);
    setSteps(txSteps(token));
    let cur = 'wallet';
    try {
      set('wallet', { state: 'active' });
      if (!w.address) await w.connect();
      await w.ensureChain();
      const wallet = w.wallet();
      const me = wallet.account!.address;
      set('wallet', { state: 'done', detail: 'X Layer · chain 196' });

      // Rules are encoded against the target's pins, which only the chain knows.
      let arg;
      if (isRules(spec)) {
        const c = await getCircuit(t.cpu, t.id);
        arg = specArg({ kind: 'rules', rules: bytesToHex(encodeRules(spec.rules, c.nIn, c.nOut)) });
      } else {
        arg = specArg({ kind: 'circuit', cpu: spec.cpu, id: spec.id });
      }

      if (token !== zeroAddress) {
        cur = 'approve';
        set('approve', { state: 'active', detail: 'Checking the current allowance' });
        const allowance = await client.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [me, COURT as Hex] });
        if (allowance >= amount) {
          set('approve', { state: 'done', detail: 'Allowance already covers the stake' });
        } else {
          set('approve', { state: 'active', detail: 'Confirm in your wallet' });
          const ah = await wallet.writeContract({ address: token, abi: erc20Abi, functionName: 'approve', args: [COURT as Hex, amount], chain: wallet.chain, account: wallet.account! });
          set('approve', { state: 'active', tx: ah, detail: 'Waiting for the receipt' });
          await confirm(ah);
          set('approve', { state: 'done', tx: ah, detail: `${stake} ${meta.symbol} approved` });
        }
      }

      cur = 'open';
      set('open', { state: 'active', detail: 'Confirm in your wallet' });
      const block = await client.getBlock();
      const expiry = Number(block.timestamp) + Math.round(h * 3600);
      const hash = await wallet.writeContract({
        address: COURT as Hex, abi: courtAbi, functionName: 'open',
        args: [t.cpu, t.id, arg, token, amount, expiry], value: token === zeroAddress ? amount : 0n, chain: wallet.chain, account: wallet.account!,
      });
      set('open', { state: 'done', tx: hash, detail: 'Submitted' });

      cur = 'confirm';
      set('confirm', { state: 'active', detail: 'Waiting for the receipt' });
      const r = await confirm(hash);
      const ev = r.logs
        .map((l) => { try { return decodeEventLog({ abi: courtAbi, data: l.data, topics: l.topics }); } catch { return null; } })
        .find((e) => e?.eventName === 'BountyOpened') as any;
      const id = ev?.args?.id as bigint;
      set('confirm', { state: 'done', detail: `Bounty #${id} is live in block ${r.blockNumber}` });
      setCreated(id);
    } catch (e) {
      set(cur, { state: 'error', detail: errMsg(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-8">
      <header className="flex max-w-[640px] flex-col gap-2">
        <span className="eyebrow">Open a bounty</span>
        <h1 className="text-xl font-semibold tracking-[-0.02em]">Put a stake behind a circuit</h1>
        <p className="text-md text-muted">
          Your stake says the target meets its spec on every input: it computes what another circuit computes, or it never breaks your rules.
          Anyone who finds an input that breaks it takes the stake. If nobody does by the expiry, you withdraw it. If a netlist changes on-chain,
          the bounty voids and you withdraw at once.
        </p>
      </header>

      {!courtConfigured() && <Notice>MiterCourt isn't deployed on this network yet. You can still check a spec below.</Notice>}

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="flex flex-col gap-4">
          <div className="card flex flex-col gap-4 p-5">
            <label className="flex flex-col gap-1.5">
              <span className="label">Target circuit (processor:id)</span>
              <input className="input" placeholder="0x87BF…:3522" value={target} onChange={(e) => setTarget(e.target.value)} spellCheck={false} />
            </label>
            <SpecField mode={mode} setMode={setMode} circuit={circuit} setCircuit={setCircuit} rules={rules} setRules={setRules} error={specError} />
            <div className="grid gap-4 sm:grid-cols-[auto_1fr_1fr]">
              <div className="flex flex-col gap-1.5">
                <span className="label">Pay in</span>
                <div className="seg" role="group" aria-label="Stake token">
                  <button type="button" aria-pressed={token === zeroAddress} onClick={() => pickToken(zeroAddress)}>OKB</button>
                  <button type="button" aria-pressed={token === USDT0} onClick={() => pickToken(USDT0)}>USD₮0</button>
                </div>
              </div>
              <label className="flex flex-col gap-1.5">
                <span className="label">Stake ({meta.symbol})</span>
                <input className="input" inputMode="decimal" value={stake} onChange={(e) => setStake(e.target.value)} />
              </label>
              <label className="flex flex-col gap-1.5">
                <span className="label">Locked for (hours)</span>
                <input className="input" inputMode="decimal" value={hours} onChange={(e) => setHours(e.target.value)} />
              </label>
            </div>
            <div className="flex flex-wrap gap-2 border-t border-line pt-4">
              <button className="btn-ghost" disabled={!t || !spec || miter.running} onClick={() => t && spec && miter.run(t, spec)}>
                {miter.running ? 'Checking…' : 'Check the spec first'}
              </button>
              <button className="btn-accent" disabled={!valid || busy || !courtConfigured()} onClick={submit}>
                {busy ? 'Opening…' : `Open bounty · ${stake || 0} ${meta.symbol}`}
              </button>
            </div>
          </div>

          {checked && o?.verdict.kind === 'counterexample' && (
            <Notice tone="broken">
              The target already breaks this spec, so anyone can claim this bounty right away. Only fund it if that's what you want, for example to demo a payout.
            </Notice>
          )}
          {checked && o?.verdict.kind === 'equivalent' && (
            <Notice tone="proven">
              MiniSat proved no input breaks this spec, so nobody can claim this stake. It works as a public bond: the circuit is bonded, and the bond voids if a netlist ever changes.
            </Notice>
          )}
          {o && <OutcomeCard o={o} />}
          {created !== null && (
            <Notice tone="proven">
              Bounty #{String(created)} is open. <Link className="underline" href={`/bounty?id=${created}`}>View it</Link>
            </Notice>
          )}
        </div>

        <aside className="flex h-fit flex-col gap-4">
          <div className="card p-5">
            <div className="mb-4 text-sm font-medium">Opening</div>
            <Steps items={steps} />
          </div>
          {(miter.running || o || miter.error) && (
            <div className="card p-5">
              <div className="mb-4 text-sm font-medium">Spec check</div>
              <Steps items={miter.steps} />
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}

export default function NewPage() {
  return (
    <Suspense>
      <NewBounty />
    </Suspense>
  );
}
