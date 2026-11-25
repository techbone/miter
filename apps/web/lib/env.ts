import type { Hex } from 'viem';

export const RPC_URL = process.env.NEXT_PUBLIC_XLAYER_RPC_URL || 'https://rpc.xlayer.tech';
/** True when pointed at a local Hardhat fork of X Layer mainnet (dev / demo rehearsal). */
export const IS_FORK = /127\.0\.0\.1|localhost/.test(RPC_URL);
export const RPCS = IS_FORK ? [RPC_URL] : [RPC_URL, 'https://xlayerrpc.okx.com'];
/**
 * TapeOut reads (netlists, circuitInfo, eval, stats) always use public X Layer mainnet RPCs.
 * On a local fork those reads are identical, and going through the fork node would make it
 * fetch remote state call by call. MiterCourt and transactions use RPCS.
 */
export const TAPEOUT_RPCS = process.env.NEXT_PUBLIC_TAPEOUT_RPC_URL
  ? [process.env.NEXT_PUBLIC_TAPEOUT_RPC_URL] // rehearsal: circuits taped out on a fork exist only there
  : ['https://rpc.xlayer.tech', 'https://xlayerrpc.okx.com'];
/** The withdraw guard taped out by scripts/guard-demo.ts (`cpu:id`) and its GuardedVault, if deployed. */
export const GUARD = process.env.NEXT_PUBLIC_MITER_GUARD || '';
export const VAULT = (process.env.NEXT_PUBLIC_MITER_VAULT || '') as Hex | '';
/** USD₮0 on X Layer (6 decimals): the stablecoin the app offers for stakes. */
export const USDT0 = '0x779Ded0c9e1022225f8E0630b35a9b54bE713736' as Hex;
export const COURT = (process.env.NEXT_PUBLIC_MITER_COURT_ADDRESS || '') as Hex | '';
export const EXPLORER = (process.env.NEXT_PUBLIC_EXPLORER_URL || 'https://web3.okx.com/explorer/x-layer').replace(/\/$/, '');

export const explorerTx = (h: string) => (IS_FORK ? undefined : `${EXPLORER}/tx/${h}`);
export const explorerAddr = (a: string) => (IS_FORK ? undefined : `${EXPLORER}/address/${a}`);
