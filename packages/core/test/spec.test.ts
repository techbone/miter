import { describe, expect, it } from 'vitest';
import { mapResolver, type Circuit } from '../src/circuit.js';
import { buildWithdrawGuard, WITHDRAW_GUARD_RULES } from '../src/examples.js';
import { bytesToHex, packBits } from '../src/netlist.js';
import { evaluate } from '../src/sim.js';
import { runMiter } from '../src/solve.js';
import { buildPropertyMiter, decodeRules, encodeRules, formatRules, parseRules, violatedRule } from '../src/spec.js';
import { register, rippleAdder } from './helpers.js';

describe('property specs', () => {
  it('parses, encodes to the contract layout, decodes and formats back', () => {
    const rules = parseRules(WITHDRAW_GUARD_RULES);
    expect(rules).toHaveLength(2);
    const bytes = encodeRules(rules, 4, 1);
    // inMask‖inVal‖outMask‖outVal per rule, 1 byte each for 4→1 pins
    expect(bytesToHex(bytes)).toBe('0x0101010008080100');
    expect(formatRules(decodeRules(bytes, 4, 1))).toBe('when in[0]=1 then out[0]=0\nwhen in[3]=1 then out[0]=0');
  });

  it('handles multi-byte pins, conjunctions and "always"', () => {
    const rules = parseRules('when in[9]=1, in[0]=0 then out[8]=1 and out[0]=0\nalways out[3]=1');
    const back = decodeRules(encodeRules(rules, 10, 9), 10, 9);
    expect(formatRules(back)).toBe('when in[0]=0, in[9]=1 then out[0]=0, out[8]=1\nalways out[3]=1');
  });

  it('rejects malformed rules with the line number', () => {
    expect(() => parseRules('when in[0]=1 then in[1]=0')).toThrow(/line 1/);
    expect(() => parseRules('# only a comment')).toThrow(/at least one rule/);
    expect(() => parseRules('\nwhen in[0]=1, in[0]=0 then out[0]=1')).toThrow(/line 2.*both 0 and 1/);
    expect(() => encodeRules(parseRules('always out[1]=1'), 4, 1)).toThrow(/out of range/);
  });

  it('finds the off-by-one in the withdraw guard, and the simulator confirms the breach', () => {
    const map = new Map<string, Circuit>();
    const guard = register(map, 1n, buildWithdrawGuard());
    expect(guard.gateCount).toBe(7);
    const rules = parseRules(WITHDRAW_GUARD_RULES);
    const v = runMiter(buildPropertyMiter(guard, rules, mapResolver(map)));
    expect(v.kind).toBe('counterexample');
    if (v.kind !== 'counterexample') return;
    expect(bytesToHex(v.input)).toBe('0x08'); // not paused, amount 4: the only breaking input
    const out = evaluate(guard, v.input, mapResolver(map));
    expect(violatedRule(rules, v.input, out)).toEqual({ index: 1, demanded: Uint8Array.of(0) });
  });

  it('proves the fixed guard meets the spec, and agrees with an exhaustive check', () => {
    const map = new Map<string, Circuit>();
    const guard = register(map, 2n, buildWithdrawGuard({ fixed: true }));
    const rules = parseRules(WITHDRAW_GUARD_RULES);
    expect(runMiter(buildPropertyMiter(guard, rules, mapResolver(map))).kind).toBe('equivalent');
    for (let x = 0; x < 16; x++) {
      const input = packBits([x & 1, (x >> 1) & 1, (x >> 2) & 1, (x >> 3) & 1]);
      expect(violatedRule(rules, input, evaluate(guard, input, mapResolver(map)))).toBeNull();
    }
  });

  it('agrees with brute force on random rules over an 8-bit adder', () => {
    const map = new Map<string, Circuit>();
    const add = register(map, 3n, rippleAdder(4)); // 8 → 5
    let seed = 7;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n);
    for (let trial = 0; trial < 40; trial++) {
      const lines = Array.from({ length: 1 + rnd(3) }, () => {
        const when = Array.from({ length: rnd(4) }, () => `in[${rnd(8)}]=${rnd(2)}`);
        const then = Array.from({ length: 1 + rnd(2) }, () => `out[${rnd(5)}]=${rnd(2)}`);
        return when.length ? `when ${when.join(', ')} then ${then.join(', ')}` : `always ${then.join(', ')}`;
      });
      let rules;
      try { rules = parseRules(lines.join('\n')); } catch { continue; } // contradictory random terms
      let brute: Uint8Array | null = null;
      for (let x = 0; x < 256 && !brute; x++) {
        const input = Uint8Array.of(x);
        if (violatedRule(rules, input, evaluate(add, input, mapResolver(map)))) brute = input;
      }
      const v = runMiter(buildPropertyMiter(add, rules, mapResolver(map)));
      expect(v.kind === 'counterexample').toBe(brute !== null);
      if (v.kind === 'counterexample') expect(violatedRule(rules, v.input, evaluate(add, v.input, mapResolver(map)))).not.toBeNull();
    }
  });
});
