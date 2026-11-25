/**
 * Seeds a local Hardhat fork of X Layer mainnet for UI rehearsal: deploys MiterCourt,
 * opens bounties on live circuits (two equivalence, one property) and declares a
 * canonical spec for the AND circuit as its real owner (impersonated). Prints the
 * court address and funded hunter/owner addresses. Free: nothing touches mainnet.
 *
 *   (in contracts/) npx hardhat node   then   tsx seed-fork.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWalletClient, http, parseAbi, parseEther, toHex, zeroAddress, type Abi, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { makeClient, xLayer } from '@miter/core';

const RPC = 'http://127.0.0.1:8545';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const art = JSON.parse(readFileSync(resolve(root, 'contracts/artifacts/contracts/MiterCourt.sol/MiterCourt.json'), 'utf8'));
const abi = art.abi as Abi;
const pub = makeClient([RPC]);
const chain = { ...xLayer, rpcUrls: { default: { http: [RPC] } } } as const;

async function fresh() {
  const a = privateKeyToAccount(generatePrivateKey());
  await pub.request({ method: 'hardhat_setBalance' as any, params: [a.address, toHex(parseEther('10'))] as any });
  await pub.request({ method: 'hardhat_impersonateAccount' as any, params: [a.address] as any });
  return a;
}

// X Layer produces a block about every second; a Hardhat fork only mines on transactions.
// Match the real chain so the UI's "wait one block" step behaves as on mainnet.
await pub.request({ method: 'evm_setIntervalMining' as any, params: [1000] as any });

const funder = await fresh();
const hunter = await fresh();
const w = createWalletClient({ account: funder, chain, transport: http(RPC) });
const wait = (hash: Hex) => pub.waitForTransactionReceipt({ hash });

const deploy = await wait(await w.deployContract({ abi, bytecode: art.bytecode, args: ['0x1f09DAeFA827f02CBb40967cc91b259763760761', funder.address, 500] }));
const court = deploy.contractAddress!;
const now = Number((await pub.getBlock()).timestamp);
const AND = { cpu: '0x87BFCa3494Aa228fF589ab9B642143A5e8c8F9a6' as Hex, id: 3522n };
const NAND_B = { cpu: '0x87BFCa3494Aa228fF589ab9B642143A5e8c8F9a6' as Hex, id: 2054n };
const eq = (cpu: Hex, id: bigint) => ({ kind: 0, cpu, id, rules: '0x' as Hex });
const prop = (rules: Hex) => ({ kind: 1, cpu: zeroAddress, id: 0n, rules });
const open = (t: { cpu: Hex; id: bigint }, spec: object, amount: bigint, hours: number) =>
  w.writeContract({ address: court, abi, functionName: 'open', args: [t.cpu, t.id, spec, zeroAddress, amount, now + hours * 3600], value: amount }).then(wait);
// #1: AND vs NAND: claimable (they're complements)
await open(AND, eq('0x60918C204F3c94630D3D793738Fc36293c8405D6', 1010n), parseEther('0.25'), 72);
// #2: two copies of an 8-bit adder: a pure bond (provably unclaimable)
await open({ cpu: '0x69F663931209096037474d7C20402232E5C762cA', id: 717n }, eq('0x4f3B708af365B8f339Dd35a8985Ffe06c2553400', 27n), parseEther('0.5'), 7 * 24);
// #3: AND against a rule: "when in[0]=1, in[1]=1 then out[0]=0" (claimable with 0x03)
await open(AND, prop('0x03030100'), parseEther('0.1'), 72);

// The AND circuit's real owner declares its canonical spec (same rule), so its page shows Unbroken.
const ownerAbi = parseAbi(['function ownerOf(uint256) view returns (address)']);
const andOwner = await pub.readContract({ address: AND.cpu, abi: ownerAbi, functionName: 'ownerOf', args: [AND.id] });
const nandOwner = await pub.readContract({ address: NAND_B.cpu, abi: ownerAbi, functionName: 'ownerOf', args: [NAND_B.id] });
for (const o of [andOwner, nandOwner]) {
  await pub.request({ method: 'hardhat_impersonateAccount' as any, params: [o] as any });
  await pub.request({ method: 'hardhat_setBalance' as any, params: [o, toHex(parseEther('10'))] as any });
}
const wo = createWalletClient({ account: andOwner, chain, transport: http(RPC) });
await wait(await wo.writeContract({ address: court, abi, functionName: 'declareSpec', args: [AND.cpu, AND.id, prop('0x03030100')] }));

const out = { court, funder: funder.address, hunter: hunter.address, andOwner, nandOwner };
writeFileSync(resolve(root, 'scripts/.fork-seed.json'), JSON.stringify(out, null, 2));
console.log(out);
