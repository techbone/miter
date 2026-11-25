import { NetlistBuilder } from './builder.js';

/**
 * The demo guard: a withdrawal fuse for a vault, small enough to tape out for cents.
 *
 *   in[0]      paused
 *   in[1..3]   amount in units, LSB first (0–7)
 *   out[0]     allow
 *
 * Intended behaviour (the property spec below): deny when paused, and deny 4 units or more.
 * The shipped logic denies "amount > 4" instead of "amount >= 4", an off-by-one that
 * allows exactly 4 units. Input 0x08 (not paused, amount 4) breaks it.
 */
export const WITHDRAW_GUARD_RULES = `# paused: every withdrawal is denied
when in[0]=1 then out[0]=0
# 4 units or more: denied
when in[3]=1 then out[0]=0`;

export function buildWithdrawGuard(opts: { fixed?: boolean } = {}) {
  const b = new NetlistBuilder(4);
  const [paused, a0, a1, a2] = b.inputs(0, 4);
  // too big: buggy = a2 & (a1 | a0) (amount ≥ 5), fixed = a2 (amount ≥ 4)
  const notTooBig = opts.fixed ? b.not(a2) : b.nand(a2, b.or(a0, a1));
  const allow = b.and(b.not(paused), notTooBig);
  return b.build([allow]);
}
