import { Cnf, encodeBeat, type MiterProblem } from './cnf.js';
import type { Circuit, Resolver } from './circuit.js';

/**
 * Property specs, byte-compatible with MiterCourt.
 *
 * A rule says: whenever the input bits in `when` hold, the output bits in `then` must
 * hold. On chain a rule is inMask‖inVal‖outMask‖outVal, each ceil(n/8) bytes, bits
 * packed LSB first (TAP-02). An input x breaks a rule when (x & inMask) == inVal and
 * (eval(x) & outMask) != outVal. A spec is broken when any rule is.
 *
 * Text form, one rule per line (`#` starts a comment):
 *   when in[0]=1 then out[0]=0
 *   when in[3]=1, in[1]=0 then out[0]=0, out[1]=1
 *   always out[2]=0
 */
export interface Rule {
  when: Map<number, 0 | 1>; // input bit → required value
  then: Map<number, 0 | 1>; // output bit → required value
}

export const KIND_EQUIVALENCE = 0;
export const KIND_PROPERTY = 1;

const bytesFor = (n: number) => Math.ceil(n / 8);

export function encodeRules(rules: Rule[], nIn: number, nOut: number): Uint8Array {
  const inB = bytesFor(nIn);
  const outB = bytesFor(nOut);
  const len = 2 * inB + 2 * outB;
  const out = new Uint8Array(rules.length * len);
  rules.forEach((r, i) => {
    const base = i * len;
    for (const [bit, v] of r.when) {
      if (bit < 0 || bit >= nIn) throw new Error(`in[${bit}] is out of range (circuit has ${nIn} inputs)`);
      out[base + (bit >> 3)] |= 1 << (bit & 7);
      if (v) out[base + inB + (bit >> 3)] |= 1 << (bit & 7);
    }
    if (r.then.size === 0) throw new Error(`rule ${i + 1} constrains no output`);
    for (const [bit, v] of r.then) {
      if (bit < 0 || bit >= nOut) throw new Error(`out[${bit}] is out of range (circuit has ${nOut} outputs)`);
      out[base + 2 * inB + (bit >> 3)] |= 1 << (bit & 7);
      if (v) out[base + 2 * inB + outB + (bit >> 3)] |= 1 << (bit & 7);
    }
  });
  return out;
}

export function decodeRules(bytes: Uint8Array, nIn: number, nOut: number): Rule[] {
  const inB = bytesFor(nIn);
  const outB = bytesFor(nOut);
  const len = 2 * inB + 2 * outB;
  if (len === 0 || bytes.length % len) throw new Error('rules length does not match the circuit pins');
  const rules: Rule[] = [];
  const bit = (b: number, i: number) => ((b >> (i & 7)) & 1) as 0 | 1;
  for (let base = 0; base < bytes.length; base += len) {
    const when = new Map<number, 0 | 1>();
    const then = new Map<number, 0 | 1>();
    for (let i = 0; i < nIn; i++) if (bit(bytes[base + (i >> 3)], i)) when.set(i, bit(bytes[base + inB + (i >> 3)], i));
    for (let i = 0; i < nOut; i++) {
      if (bit(bytes[base + 2 * inB + (i >> 3)], i)) then.set(i, bit(bytes[base + 2 * inB + outB + (i >> 3)], i));
    }
    rules.push({ when, then });
  }
  return rules;
}

const TERM = /^(in|out)\s*\[\s*(\d+)\s*\]\s*=\s*([01])$/;

function parseTerms(src: string, want: 'in' | 'out', line: number): Map<number, 0 | 1> {
  const m = new Map<number, 0 | 1>();
  for (const raw of src.split(/\s*(?:,|\band\b)\s*/)) {
    const t = raw.trim();
    if (!t) continue;
    const x = TERM.exec(t);
    if (!x || x[1] !== want) throw new Error(`line ${line}: expected ${want}[i]=0 or ${want}[i]=1, got "${t}"`);
    const i = Number(x[2]);
    const v = Number(x[3]) as 0 | 1;
    if (m.has(i) && m.get(i) !== v) throw new Error(`line ${line}: ${want}[${i}] is required to be both 0 and 1`);
    m.set(i, v);
  }
  return m;
}

export function parseRules(text: string): Rule[] {
  const rules: Rule[] = [];
  text.split('\n').forEach((rawLine, idx) => {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) return;
    const n = idx + 1;
    const always = /^always\s+(.+)$/i.exec(line);
    if (always) {
      rules.push({ when: new Map(), then: parseTerms(always[1], 'out', n) });
      return;
    }
    const wt = /^when\s+(.+?)\s+then\s+(.+)$/i.exec(line);
    if (!wt) throw new Error(`line ${n}: expected "when in[i]=v then out[j]=w" or "always out[j]=w"`);
    const then = parseTerms(wt[2], 'out', n);
    if (then.size === 0) throw new Error(`line ${n}: a rule must constrain at least one output`);
    rules.push({ when: parseTerms(wt[1], 'in', n), then });
  });
  if (!rules.length) throw new Error('write at least one rule');
  return rules;
}

export function formatRule(r: Rule): string {
  const fmt = (p: string, m: Map<number, 0 | 1>) => [...m].sort((a, b) => a[0] - b[0]).map(([i, v]) => `${p}[${i}]=${v}`).join(', ');
  return r.when.size ? `when ${fmt('in', r.when)} then ${fmt('out', r.then)}` : `always ${fmt('out', r.then)}`;
}

export const formatRules = (rules: Rule[]) => rules.map(formatRule).join('\n');

/**
 * Mirrors MiterCourt._violatedRule: the first rule the (input, output) pair breaks,
 * and the output that rule demanded. Returns null if every rule holds.
 */
export function violatedRule(rules: Rule[], input: Uint8Array, output: Uint8Array): { index: number; demanded: Uint8Array } | null {
  const get = (b: Uint8Array, i: number) => (b[i >> 3] >> (i & 7)) & 1;
  for (let r = 0; r < rules.length; r++) {
    const { when, then } = rules[r];
    if (![...when].every(([i, v]) => get(input, i) === v)) continue;
    if ([...then].every(([i, v]) => get(output, i) === v)) continue;
    const demanded = Uint8Array.from(output);
    for (const [i, v] of then) demanded[i >> 3] = v ? demanded[i >> 3] | (1 << (i & 7)) : demanded[i >> 3] & ~(1 << (i & 7));
    return { index: r, demanded };
  }
  return null;
}

/**
 * Property miter: SAT iff some input breaks some rule. Each rule gets a selector v_r
 * with v_r → (every `when` literal) and v_r → (some `then` bit differs); the clause
 * OR(v_r) asks for one. One-sided implications are enough for satisfiability.
 * UNSAT ⇒ the property holds on all 2^nIn inputs ("equivalent" in MiterVerdict terms).
 */
export function buildPropertyMiter(target: Circuit, rules: Rule[], resolve: Resolver): MiterProblem {
  if (target.nState) throw new Error('stateful circuits need bounded unrolling (M3)');
  const cnf = new Cnf();
  const inputVars = Array.from({ length: target.nIn }, () => cnf.newVar());
  const outs = encodeBeat(cnf, target, inputVars, [], resolve).outputs;
  const selectors: number[] = [];
  let trivial = false;
  for (const r of rules) {
    const differs = [...r.then].map(([i, v]) => (v ? -outs[i] : outs[i])).filter((l) => l !== cnf.F);
    if (!differs.length) continue; // this rule holds structurally
    const conds = [...r.when].map(([i, v]) => (v ? inputVars[i] : -inputVars[i]));
    if (differs.includes(cnf.T) && conds.length === 0) trivial = true;
    const v = cnf.newVar();
    for (const c of conds) cnf.add([-v, c]);
    if (!differs.includes(cnf.T)) cnf.add([-v, ...differs]);
    selectors.push(v);
  }
  const res = selectors.length ? cnf.any(selectors) : 'unsat-trivial';
  return {
    cnf,
    inputVars,
    shortcut: trivial ? 'sat-trivial' : res === 'added' ? undefined : res,
    stats: { vars: cnf.nVars, clauses: cnf.clauses.length, nands: cnf.nands, differingOutputs: selectors.length },
  };
}
