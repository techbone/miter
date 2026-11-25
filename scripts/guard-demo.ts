/**
 * The M2 story end to end, on real TapeOut rails:
 *
 *   1. tape out the withdraw guard from @miter/core (7 NANDs, one off-by-one bug)
 *   2. its owner declares the canonical property spec on MiterCourt
 *   3. GuardedVault trusts the guard while Miter says Unbroken (and the bug lets 4 units out)
 *   4. a hunter's MiniSat run finds the breaking input, claims a property bounty
 *   5. statusOf flips to Broken and the vault fails closed
 *
 *   Fork (free):  pnpm guard-demo               (expects `hardhat node` on :8545)
 *   Mainnet:      pnpm guard-demo --mainnet     (dry run: prints the cost, sends nothing)
 *                 pnpm guard-demo --mainnet --broadcast
 *
 * Mainnet uses DEPLOYER (designer, funder, vault admin) and HUNTER from .env, and the
 * MiterCourt in MITER_COURT_ADDRESS (run `pnpm e2e --mainnet --broadcast` first).
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createWalletClient, decodeEventLog, encodeAbiParameters, formatEther, getAddress, http, keccak256, parseAbi, parseEther,
  toHex, zeroAddress, type Abi, type Hex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  buildPropertyMiter, buildWithdrawGuard, bytesToHex, encodeRules, evaluate, evalOnChain, loadCircuit, makeClient,
  mapResolver, parseRules, runMiter, violatedRule, WITHDRAW_GUARD_RULES, xLayer, type Circuit,
} from '@miter/core';

const root = resolvePath(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (n: string) => args.includes(`--${n}`);
const opt = (n: string, d: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
if (existsSync(resolvePath(root, '.env'))) {
  for (const line of readFileSync(resolvePath(root, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}

const MAINNET = flag('mainnet');
const BROADCAST = flag('broadcast');
const RPC = MAINNET ? (process.env.XLAYER_RPC_URL ?? 'https://rpc.xlayer.tech') : opt('rpc', 'http://127.0.0.1:8545');
const CPU = getAddress(opt('cpu', '0x87BFCa3494Aa228fF589ab9B642143A5e8c8F9a6'));
const STAKE = parseEther(opt('stake', MAINNET ? '0.0005' : '1'));
const UNIT = parseEther(MAINNET ? '0.00001' : '0.1');
const DEPOSIT = UNIT * 10n;

const art = (p: string) => JSON.parse(readFileSync(resolvePath(root, `contracts/artifacts/contracts/${p}`), 'utf8'));
const courtArt = art('MiterCourt.sol/MiterCourt.json');
const vaultArt = art('examples/GuardedVault.sol/GuardedVault.json');
const courtAbi = courtArt.abi as Abi;
const vaultAbi = vaultArt.abi as Abi;
const cpuAbi = parseAbi([
  'function TAPEOUT_FEE() view returns (uint256)',
  'function transistors() view returns (address)',
  'function tapeout(bytes netlist, uint32 nIn, uint32 nOut) payable returns (uint256)',
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
]);
const trAbi = parseAbi([
  'function mintPrice() view returns (uint256)',
  'function supplyCap() view returns (uint256)',
  'function minted() view returns (uint256)',
  'function mint(uint256 id, uint256 amount) payable',
  'function balanceOf(address who, uint256 id) view returns (uint256)',
  'function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)',
]);
/** Holds ~5,600 id-0 transistors on X Layer; the fork borrows from it because minting is sold out. */
const TRANSISTOR_HOLDER = '0xED3c956790B201CAf8D645c6256b656FF4523a47';
const STATUS = ['Unspecified', 'Unbroken', 'Broken', 'Mutated'];

const chain = { ...xLayer, rpcUrls: { default: { http: [RPC] } } } as const;
const pub = makeClient([RPC]);
const log: any = { network: MAINNET ? 'xlayer-mainnet' : 'xlayer-fork', startedAt: new Date().toISOString(), steps: [] };
const step = (name: string, data: Record<string, unknown> = {}) => {
  log.steps.push({ step: name, at: new Date().toISOString(), ...data });
  console.log(`✓ ${name}`, Object.keys(data).length ? JSON.stringify(data, (_, v) => (typeof v === 'bigint' ? v.toString() : v)) : '');
};
const envPath = resolvePath(root, '.env');
const setEnv = (key: string, value: string) => {
  const src = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
  const re = new RegExp(`^${key}=.*$`, 'm');
  writeFileSync(envPath, re.test(src) ? src.replace(re, `${key}=${value}`) : `${src.replace(/\n?$/, '\n')}${key}=${value}\n`, { mode: 0o600 });
};

// 1. the guard and its spec, checked off-chain first
const guard = buildWithdrawGuard();
const rules = parseRules(WITHDRAW_GUARD_RULES);
const rulesHex = bytesToHex(encodeRules(rules, guard.nIn, guard.nOut));
const gates = BigInt(guard.netlist.elements.length);
const [fee, transistors] = await Promise.all([
  pub.readContract({ address: CPU, abi: cpuAbi, functionName: 'TAPEOUT_FEE' }),
  pub.readContract({ address: CPU, abi: cpuAbi, functionName: 'transistors' }),
]);
const [price, cap, minted] = await Promise.all(
  (['mintPrice', 'supplyCap', 'minted'] as const).map((f) => pub.readContract({ address: transistors, abi: trAbi, functionName: f })),
);
const soldOut = minted >= cap;
const tapeCost = fee + (soldOut ? 0n : price * gates);
const designerAddr = MAINNET ? privateKeyToAccount(process.env.DEPLOYER_PRIVATE_KEY as Hex).address : undefined;
const held = designerAddr ? await pub.readContract({ address: transistors, abi: trAbi, functionName: 'balanceOf', args: [designerAddr, 0n] }) : 0n;
step('built the withdraw guard', {
  netlist: bytesToHex(guard.bytes), gates, rules: WITHDRAW_GUARD_RULES.split('\n').filter((l) => !l.startsWith('#')), rulesHex,
  transistors: { contract: transistors, minted: `${minted}/${cap}`, soldOut, designerHolds: designerAddr ? held : 'n/a' },
  cost: { tapeoutFee: formatEther(fee), transistors: soldOut ? `${gates} from a holder` : `${gates} × ${formatEther(price)} OKB` },
});
if (MAINNET && soldOut && held < gates) {
  console.log(`\nTransistor minting is sold out (${minted}/${cap}). The designer ${designerAddr} holds ${held} of the ${gates} needed.`);
  console.log(`Ask a holder to send ${gates - held} id-0 transistors (ERC-1155 at ${transistors}) to that address, then rerun.`);
  process.exit(1);
}
if (MAINNET && !BROADCAST) {
  console.log(`\nMainnet dry run. Broadcasting spends about ${formatEther(tapeCost + STAKE + DEPOSIT)} OKB plus gas:`);
  console.log(`  ${formatEther(tapeCost)} to tape out the guard (gone), ${formatEther(STAKE)} bounty stake (95% goes to the hunter wallet),`);
  console.log(`  ${formatEther(DEPOSIT)} vault deposit (4 units come back, the rest stays locked once the vault fails closed).`);
  console.log('Add --broadcast to send. Nothing was sent.');
  process.exit(0);
}

// 2. accounts
async function account(envKey: string) {
  if (MAINNET) {
    const pk = process.env[envKey] as Hex | undefined;
    if (!pk) throw new Error(`${envKey} missing in .env`);
    return privateKeyToAccount(pk);
  }
  const a = privateKeyToAccount(generatePrivateKey());
  await pub.request({ method: 'hardhat_setBalance' as any, params: [a.address, toHex(parseEther('10'))] as any });
  return a;
}
const designer = await account('DEPLOYER_PRIVATE_KEY');
const hunter = await account('HUNTER_PRIVATE_KEY');
const wd = createWalletClient({ account: designer, chain, transport: http(RPC) });
const wh = createWalletClient({ account: hunter, chain, transport: http(RPC) });
const wait = async (hash: Hex) => {
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`tx ${hash} reverted`);
  return r;
};
if (MAINNET) {
  const bal = await pub.getBalance({ address: designer.address });
  const need = tapeCost + STAKE + DEPOSIT + parseEther('0.0003');
  if (bal < need) throw new Error(`deployer has ${formatEther(bal)} OKB, needs about ${formatEther(need)}`);
}

// 3. court (current build)
let court = (MAINNET ? process.env.MITER_COURT_ADDRESS : opt('court', '')) as Hex | undefined;
if (court) {
  const ok = await pub.readContract({ address: court, abi: courtAbi, functionName: 'specKeyOf', args: [{ kind: 1, cpu: zeroAddress, id: 0n, rules: rulesHex }] }).then(() => true, () => false);
  if (!ok) throw new Error(`MiterCourt at ${court} predates this build. Run \`pnpm e2e --mainnet --broadcast\` first.`);
} else {
  if (MAINNET) throw new Error('MITER_COURT_ADDRESS missing. Run `pnpm e2e --mainnet --broadcast` first.');
  const h = await wd.deployContract({ abi: courtAbi, bytecode: courtArt.bytecode, args: ['0x1f09DAeFA827f02CBb40967cc91b259763760761', designer.address, 500] });
  court = (await wait(h)).contractAddress!;
  step('deployed MiterCourt (fork)', { court });
}
log.court = court;

// 4. tape out: transistors (ERC-1155 id 0, one per gate) + the processor fee
let mintTx: Hex | undefined;
const have = await pub.readContract({ address: transistors, abi: trAbi, functionName: 'balanceOf', args: [designer.address, 0n] });
if (have < gates) {
  if (!soldOut) {
    mintTx = await wd.writeContract({ address: transistors, abi: trAbi, functionName: 'mint', args: [0n, gates - have], value: price * (gates - have) });
  } else if (!MAINNET) {
    // fork only: borrow from a holder, as a buyer would on mainnet
    await pub.request({ method: 'hardhat_impersonateAccount' as any, params: [TRANSISTOR_HOLDER] as any });
    await pub.request({ method: 'hardhat_setBalance' as any, params: [TRANSISTOR_HOLDER, toHex(parseEther('1'))] as any });
    const wHolder = createWalletClient({ account: TRANSISTOR_HOLDER, chain, transport: http(RPC) });
    mintTx = await wHolder.writeContract({ address: transistors, abi: trAbi, functionName: 'safeTransferFrom', args: [TRANSISTOR_HOLDER, designer.address, 0n, gates - have, '0x'] });
  }
  if (mintTx) await wait(mintTx);
}
const tapeTx = await wd.writeContract({ address: CPU, abi: cpuAbi, functionName: 'tapeout', args: [bytesToHex(guard.bytes), guard.nIn, guard.nOut], value: fee });
const tapeR = await wait(tapeTx);
const mintEvent = tapeR.logs
  .filter((l) => getAddress(l.address) === CPU)
  .map((l) => { try { return decodeEventLog({ abi: cpuAbi, data: l.data, topics: l.topics }); } catch { return null; } })
  .find((e) => e?.eventName === 'Transfer' && (e.args as any).from === zeroAddress) as any;
if (!mintEvent) throw new Error('no circuit mint event in the tapeout receipt');
const guardId = mintEvent.args.tokenId as bigint;
const cache = new Map<string, Circuit>();
const live = (await loadCircuit(pub, CPU, guardId, cache)).root;
if (live.netlistHash !== keccak256(bytesToHex(guard.bytes))) throw new Error('taped-out netlist differs from the built one');
step('taped out the guard', { circuit: `${CPU}:${guardId}`, mintTx, tapeTx, gasUsed: tapeR.gasUsed, netlistHash: live.netlistHash });

// 5. the owner declares what it is meant to do
const propSpec = { kind: 1, cpu: zeroAddress, id: 0n, rules: rulesHex };
const declTx = await wd.writeContract({ address: court, abi: courtAbi, functionName: 'declareSpec', args: [CPU, guardId, propSpec] });
await wait(declTx);
const status = async () => STATUS[Number(await pub.readContract({ address: court!, abi: courtAbi, functionName: 'statusOf', args: [CPU, guardId] }))];
step('owner declared the canonical spec', { tx: declTx, statusOf: await status() });

// 6. an integrator: GuardedVault
const vh = await wd.deployContract({ abi: vaultAbi, bytecode: vaultArt.bytecode, args: [court, CPU, guardId, UNIT] });
const vault = (await wait(vh)).contractAddress!;
await wait(await wd.writeContract({ address: vault, abi: vaultAbi, functionName: 'deposit', value: DEPOSIT }));
const w4 = await wd.writeContract({ address: vault, abi: vaultAbi, functionName: 'withdraw', args: [4n] });
await wait(w4);
step('GuardedVault trusts the Unbroken guard, and the bug lets 4 units out', { vault, deployTx: vh, withdraw4Tx: w4 });

// 7. a hunter: MiniSat against the declared spec, then a property bounty
const verdict = runMiter(buildPropertyMiter(live, rules, mapResolver(cache)));
if (verdict.kind !== 'counterexample') throw new Error('solver found no breaking input');
const input = bytesToHex(verdict.input);
const out = await evalOnChain(pub, CPU, guardId, verdict.input);
const broke = violatedRule(rules, verdict.input, out);
if (!broke || bytesToHex(evaluate(live, verdict.input, mapResolver(cache))) !== bytesToHex(out)) throw new Error('breach does not hold on chain');
step('MiniSat found the breaking input, confirmed by eval', { input, guardOut: bytesToHex(out), rule: broke.index + 1, solverMs: Number(verdict.ms.toFixed(2)) });

const block = await pub.getBlock();
const openTx = await wd.writeContract({ address: court, abi: courtAbi, functionName: 'open', args: [CPU, guardId, propSpec, zeroAddress, STAKE, Number(block.timestamp) + 3600], value: STAKE });
await wait(openTx);
const bountyId = (await pub.readContract({ address: court, abi: courtAbi, functionName: 'bountyCount' })) as bigint;
const salt = keccak256(toHex(crypto.getRandomValues(new Uint8Array(32))));
const commitment = keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'bytes' }, { type: 'address' }, { type: 'bytes32' }], [bountyId, input, hunter.address, salt]));
const cR = await wait(await wh.writeContract({ address: court, abi: courtAbi, functionName: 'commit', args: [commitment] }));
while ((await pub.getBlockNumber({ cacheTime: 0 })) <= cR.blockNumber) {
  if (!MAINNET) await pub.request({ method: 'evm_mine' as any, params: [] as any });
  else await new Promise((r) => setTimeout(r, 1000));
}
const revealTx = await wh.writeContract({ address: court, abi: courtAbi, functionName: 'reveal', args: [bountyId, input, salt] });
const rR = await wait(revealTx);
const claimed = rR.logs
  .map((l) => { try { return decodeEventLog({ abi: courtAbi, data: l.data, topics: l.topics }); } catch { return null; } })
  .find((e) => e?.eventName === 'Claimed') as any;
if (!claimed) throw new Error('no Claimed event');
step('hunter claimed the property bounty', {
  bountyId, openTx, revealTx, gasUsed: rR.gasUsed, guardOut: claimed.args.targetOut, specDemanded: claimed.args.specOut, paid: formatEther(claimed.args.paid),
});

// 8. the integrator fails closed
const after = await status();
if (after !== 'Broken') throw new Error(`statusOf is ${after}, expected Broken`);
let refused = '';
try {
  await pub.simulateContract({ account: designer, address: vault, abi: vaultAbi, functionName: 'withdraw', args: [1n] });
} catch (e: any) {
  refused = e?.cause?.data?.errorName ?? e?.shortMessage ?? 'reverted';
}
if (!refused.includes('GuardNotTrusted')) throw new Error(`vault did not fail closed (${refused || 'withdraw succeeded'})`);
step('statusOf is Broken and GuardedVault refuses every withdrawal', { statusOf: after, withdraw1: refused });

log.guard = `${CPU}:${guardId}`;
log.vault = vault;
log.ok = true;
log.finishedAt = new Date().toISOString();
mkdirSync(resolvePath(root, 'docs/evidence'), { recursive: true });
const file = resolvePath(root, `docs/evidence/guard-${log.network}-${Date.now()}.json`);
writeFileSync(file, JSON.stringify(log, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
if (MAINNET) {
  setEnv('MITER_GUARD', `${CPU}:${guardId}`);
  setEnv('MITER_VAULT', vault);
}
console.log(`\nGUARD DEMO PASSED · evidence: ${file.replace(root + '/', '')}`);
