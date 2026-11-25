/**
 * MiterCourt against a fork of X Layer mainnet: every eval below runs on a real
 * TapeOut processor. No processor mocks, except one etched stand-in that
 * simulates a beacon upgrade (the factory is not sealed).
 */
import hre from 'hardhat';
import { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import chai from 'chai';
import {
  decodeEventLog, encodeAbiParameters, getAddress, keccak256, parseAbi, parseAbiItem, parseEther, zeroAddress, type Hex,
} from 'viem';
import { mine, time } from '@nomicfoundation/hardhat-network-helpers';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

chai.use(chaiAsPromised);

const FACTORY = '0x1f09DAeFA827f02CBb40967cc91b259763760761';
// Live circuits found by scripts/miter.ts (2026-11-17):
const AND_4G = { cpu: getAddress('0x87BFCa3494Aa228fF589ab9B642143A5e8c8F9a6'), id: 3522n }; // 2→1 AND, 4 gates
const NAND_A = { cpu: getAddress('0x60918C204F3c94630D3D793738Fc36293c8405D6'), id: 1010n }; // 2→1 NAND, 3 gates
const NAND_B = { cpu: getAddress('0x87BFCa3494Aa228fF589ab9B642143A5e8c8F9a6'), id: 2054n }; // byte-identical to NAND_A
const STATEFUL = { cpu: getAddress('0x87BFCa3494Aa228fF589ab9B642143A5e8c8F9a6'), id: 823n }; // 4→4, 5 latch bits
const COMB_4x4 = { cpu: getAddress('0x87BFCa3494Aa228fF589ab9B642143A5e8c8F9a6'), id: 4465n }; // 4→4 combinational
const COUNTEREXAMPLE: Hex = '0x00'; // AND(0,0)=0, NAND(0,0)=1 (found by MiniSat, confirmed via eval)
const USDT0 = getAddress('0x779Ded0c9e1022225f8E0630b35a9b54bE713736'); // USD₮0 on X Layer, 6 decimals

// The withdraw guard from @miter/core examples.ts (7 NANDs, off-by-one), and its spec:
//   when in[0]=1 then out[0]=0   (paused → deny)
//   when in[3]=1 then out[0]=0   (≥ 4 units → deny)
const GUARD_NETLIST: Hex = '0x00000003000003000000040000040000000600000700000005000008000000020000020000000a0000090000000b00000b';
const GUARD_RULES: Hex = '0x0101010008080100';
const AND_BOTH_HIGH_IS_LOW: Hex = '0x03030100'; // 2→1: when in[0]=1, in[1]=1 then out[0]=0

const processorAbi = parseAbi([
  'function netlist(uint256 id) view returns (bytes)',
  'function eval(uint256 id, bytes inputs) view returns (bytes)',
  'function ownerOf(uint256 id) view returns (address)',
  'function nextId() view returns (uint256)',
  'function TAPEOUT_FEE() view returns (uint256)',
  'function transistors() view returns (address)',
  'function tapeout(bytes netlist, uint32 nIn, uint32 nOut) payable returns (uint256)',
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
]);
const transistorAbi = parseAbi([
  'function mintPrice() view returns (uint256)',
  'function mint(uint256 id, uint256 amount) payable',
  'function balanceOf(address who, uint256 id) view returns (uint256)',
  'function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)',
]);
// Holds ~5,600 id-0 transistors on X Layer (found 2026-11-25 among recent circuit owners).
const TRANSISTOR_HOLDER = getAddress('0xED3c956790B201CAf8D645c6256b656FF4523a47');
const erc20Abi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function transfer(address,uint256) returns (bool)',
  'function approve(address,uint256) returns (bool)',
]);

const Status = { Unspecified: 0, Unbroken: 1, Broken: 2, Mutated: 3 } as const;
const eq = (c: { cpu: Hex; id: bigint }) => ({ kind: 0, cpu: c.cpu, id: c.id, rules: '0x' as Hex });
const prop = (rules: Hex) => ({ kind: 1, cpu: zeroAddress as Hex, id: 0n, rules });

const salt = keccak256('0x6d69746572');
const commitmentOf = (id: bigint, input: Hex, hunter: Hex, s: Hex) =>
  keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'bytes' }, { type: 'address' }, { type: 'bytes32' }], [id, input, hunter, s]));

/**
 * Fresh random accounts. Hardhat's well-known dev accounts are EIP-7702-delegated
 * to sweeper contracts on X Layer mainnet (code 0xef0100…), so a fork inherits
 * that code and plain value transfers to them revert. See docs/build-log.md.
 */
async function freshAccount(address: Hex = privateKeyToAccount(generatePrivateKey()).address) {
  await hre.network.provider.send('hardhat_impersonateAccount', [address]);
  await hre.network.provider.send('hardhat_setBalance', [address, '0x' + parseEther('100').toString(16)]);
  return hre.viem.getWalletClient(address);
}

async function setup() {
  const [funder, hunter, thief, feeSink] = await Promise.all([freshAccount(), freshAccount(), freshAccount(), freshAccount()]);
  const pub = await hre.viem.getPublicClient();
  const court = await hre.viem.deployContract('MiterCourt', [FACTORY, feeSink.account.address, 500]);
  const expiry = Number((await time.latest()) + 3600);
  return { funder, hunter, thief, feeSink, pub, court, expiry };
}
type S = Awaited<ReturnType<typeof setup>>;

async function openBounty(s: S, target: { cpu: Hex; id: bigint }, spec: ReturnType<typeof eq>, amount = parseEther('1')) {
  await s.court.write.open([target.cpu, target.id, spec, zeroAddress, amount, s.expiry], { value: amount, account: s.funder.account });
  return await s.court.read.bountyCount();
}
const openAndVsNand = (s: S, amount?: bigint) => openBounty(s, AND_4G, eq(NAND_A), amount);

async function claim(s: S, id: bigint, input: Hex, who = s.hunter) {
  await s.court.write.commit([commitmentOf(id, input, who.account.address, salt)], { account: who.account });
  const tx = await s.court.write.reveal([id, input, salt], { account: who.account });
  return s.pub.waitForTransactionReceipt({ hash: tx });
}

function claimedEvent(s: S, rcpt: Awaited<ReturnType<typeof claim>>) {
  for (const l of rcpt.logs) {
    try {
      const e = decodeEventLog({ abi: s.court.abi, data: l.data, topics: l.topics });
      if (e.eventName === 'Claimed') return e.args as any;
    } catch { /* other contract */ }
  }
  throw new Error('no Claimed event');
}

async function resetFork() {
  const f = (hre.network.config as any).forking;
  await hre.network.provider.send('hardhat_reset', [{ forking: { jsonRpcUrl: f.url, ...(f.blockNumber ? { blockNumber: f.blockNumber } : {}) } }]);
}

describe('MiterCourt on an X Layer mainnet fork', function () {
  describe('equivalence bounties (M1 behaviour)', () => {
    it('sanity: the live processors really disagree on the counterexample', async () => {
      const pub = await hre.viem.getPublicClient();
      const a = await pub.readContract({ address: AND_4G.cpu, abi: processorAbi, functionName: 'eval', args: [AND_4G.id, COUNTEREXAMPLE] });
      const b = await pub.readContract({ address: NAND_A.cpu, abi: processorAbi, functionName: 'eval', args: [NAND_A.id, COUNTEREXAMPLE] });
      expect(a).to.equal('0x00');
      expect(b).to.equal('0x01');
    });

    it('opens a bounty, pins both netlist hashes and books the bond', async () => {
      const s = await setup();
      const id = await openAndVsNand(s);
      const b = await s.court.read.getBounty([id]);
      const tNet = await s.pub.readContract({ address: AND_4G.cpu, abi: processorAbi, functionName: 'netlist', args: [AND_4G.id] });
      const sNet = await s.pub.readContract({ address: NAND_A.cpu, abi: processorAbi, functionName: 'netlist', args: [NAND_A.id] });
      expect(b.targetHash).to.equal(keccak256(tNet));
      expect(b.specHash).to.equal(keccak256(sNet));
      expect(b.specKey).to.equal(await s.court.read.specKeyOf([eq(NAND_A)]));
      expect([b.nIn, b.nOut, b.state, b.kind]).to.deep.equal([2, 1, 1, 0]);
      const ck = await s.court.read.circuitKey([AND_4G.cpu, AND_4G.id]);
      expect(await s.court.read.bondedOf([ck, zeroAddress])).to.equal(parseEther('1'));
    });

    it('pays the hunter after commit → reveal, re-running both real circuits', async () => {
      const s = await setup();
      const id = await openAndVsNand(s);
      await s.court.write.commit([commitmentOf(id, COUNTEREXAMPLE, s.hunter.account.address, salt)], { account: s.hunter.account });
      const before = await s.pub.getBalance({ address: s.hunter.account.address }); // after the commit's gas
      const rcpt = await s.pub.waitForTransactionReceipt({ hash: await s.court.write.reveal([id, COUNTEREXAMPLE, salt], { account: s.hunter.account }) });
      const after = await s.pub.getBalance({ address: s.hunter.account.address });
      expect(after - before + rcpt.gasUsed * rcpt.effectiveGasPrice).to.equal(parseEther('0.95')); // 5% protocol fee
      const ev = claimedEvent(s, rcpt);
      expect([ev.targetOut, ev.specOut]).to.deep.equal(['0x00', '0x01']);

      const b = await s.court.read.getBounty([id]);
      expect(b.state).to.equal(2); // Paid
      expect(getAddress(b.hunter)).to.equal(getAddress(s.hunter.account.address));
      expect(await s.court.read.counterexampleOf([id])).to.equal(COUNTEREXAMPLE);
      const br = await s.court.read.breachOf([AND_4G.cpu, AND_4G.id, b.specKey]);
      expect([br.bountyId, br.input]).to.deep.equal([id, COUNTEREXAMPLE]);
      const ck = await s.court.read.circuitKey([AND_4G.cpu, AND_4G.id]);
      expect(await s.court.read.bondedOf([ck, zeroAddress])).to.equal(0n);
      // No canonical spec was declared, so integrators see Unspecified, not Broken.
      expect(await s.court.read.statusOf([AND_4G.cpu, AND_4G.id])).to.equal(Status.Unspecified);

      expect(await s.court.read.feesAccrued([zeroAddress])).to.equal(parseEther('0.05'));
      await s.court.write.sweepFees([zeroAddress]);
      expect(await s.court.read.feesAccrued([zeroAddress])).to.equal(0n);
      console.log(`      reveal gas used (equivalence): ${rcpt.gasUsed}`);
    });

    it('rejects a claim when the circuits agree (identical NANDs: no counterexample exists)', async () => {
      const s = await setup();
      const id = await openBounty(s, NAND_B, eq(NAND_A), 1n);
      const input: Hex = '0x03';
      await s.court.write.commit([commitmentOf(id, input, s.hunter.account.address, salt)], { account: s.hunter.account });
      await expect(s.court.write.reveal([id, input, salt], { account: s.hunter.account })).to.be.rejectedWith('OutputsAgree');
    });

    it('rejects a wrong-length input', async () => {
      const s = await setup();
      const id = await openAndVsNand(s);
      const input: Hex = '0x0000';
      await s.court.write.commit([commitmentOf(id, input, s.hunter.account.address, salt)], { account: s.hunter.account });
      await expect(s.court.write.reveal([id, input, salt], { account: s.hunter.account })).to.be.rejectedWith('BadInputLength');
    });

    it('refuses a reveal in the same block as its commitment', async () => {
      const s = await setup();
      const id = await openAndVsNand(s);
      await hre.network.provider.send('evm_setAutomine', [false]);
      try {
        await s.court.write.commit([commitmentOf(id, COUNTEREXAMPLE, s.hunter.account.address, salt)], { account: s.hunter.account });
        const revealTx = await s.court.write.reveal([id, COUNTEREXAMPLE, salt], { account: s.hunter.account, gas: 3_000_000n });
        await mine(1);
        const rcpt = await s.pub.waitForTransactionReceipt({ hash: revealTx });
        expect(rcpt.status).to.equal('reverted');
      } finally {
        await hre.network.provider.send('evm_setAutomine', [true]);
      }
      expect((await s.court.read.getBounty([id])).state).to.equal(1);
    });

    it('makes a copied reveal worthless to a front-runner', async () => {
      const s = await setup();
      const id = await openAndVsNand(s);
      await s.court.write.commit([commitmentOf(id, COUNTEREXAMPLE, s.hunter.account.address, salt)], { account: s.hunter.account });
      await expect(s.court.write.reveal([id, COUNTEREXAMPLE, salt], { account: s.thief.account })).to.be.rejectedWith('UnknownCommitment');
    });

    it('rejects pin mismatches, stateful circuits, identical circuits, non-processors and bad stakes', async () => {
      const s = await setup();
      const open = (t: typeof AND_4G, sp: typeof AND_4G) =>
        s.court.write.open([t.cpu, t.id, eq(sp), zeroAddress, 1n, s.expiry], { value: 1n, account: s.funder.account });
      await expect(open(AND_4G, COMB_4x4)).to.be.rejectedWith('PinMismatch');
      await expect(open(STATEFUL, COMB_4x4)).to.be.rejectedWith('Stateful');
      await expect(open(NAND_A, NAND_A)).to.be.rejectedWith('SameCircuit');
      await expect(open({ cpu: s.funder.account.address, id: 1n }, NAND_A)).to.be.rejectedWith('NotProcessor');
      await expect(
        s.court.write.open([AND_4G.cpu, AND_4G.id, eq(NAND_A), zeroAddress, 2n, s.expiry], { value: 1n, account: s.funder.account }),
      ).to.be.rejectedWith('BadStake');
    });

    it('voids instead of paying when a netlist changes after open (unsealed factory)', async () => {
      const s = await setup();
      const id = await openAndVsNand(s);
      await s.court.write.commit([commitmentOf(id, COUNTEREXAMPLE, s.hunter.account.address, salt)], { account: s.hunter.account });
      const mutant = await hre.viem.deployContract('MutatedProcessor');
      await hre.network.provider.send('hardhat_setCode', [NAND_A.cpu, await s.pub.getCode({ address: mutant.address })]);
      await s.court.write.reveal([id, COUNTEREXAMPLE, salt], { account: s.hunter.account });
      const b = await s.court.read.getBounty([id]);
      expect(b.state).to.equal(3); // Voided
      const br = await s.court.read.breachOf([AND_4G.cpu, AND_4G.id, b.specKey]);
      expect(br.atBlock).to.equal(0n); // nothing recorded against logic that moved
      await s.court.write.withdraw([id], { account: s.funder.account });
      expect((await s.court.read.getBounty([id])).state).to.equal(4);
      await resetFork();
    });

    it('locks the stake until expiry, then lets the funder withdraw', async () => {
      const s = await setup();
      const id = await openAndVsNand(s);
      await expect(s.court.write.withdraw([id], { account: s.funder.account })).to.be.rejectedWith('NotWithdrawable');
      await expect(s.court.write.withdraw([id], { account: s.hunter.account })).to.be.rejectedWith('NotFunder');
      await time.increaseTo(s.expiry + 1);
      await s.court.write.withdraw([id], { account: s.funder.account });
      expect((await s.court.read.getBounty([id])).state).to.equal(4); // Withdrawn
    });

    it('does not pay twice', async () => {
      const s = await setup();
      const id = await openAndVsNand(s);
      await claim(s, id, COUNTEREXAMPLE);
      const salt2 = keccak256('0x02');
      await s.court.write.commit([commitmentOf(id, COUNTEREXAMPLE, s.thief.account.address, salt2)], { account: s.thief.account });
      await expect(s.court.write.reveal([id, COUNTEREXAMPLE, salt2], { account: s.thief.account })).to.be.rejectedWith('NotOpen');
    });
  });

  describe('property bounties (M2)', () => {
    it('pays for an input that breaks a rule on a live circuit, and reports the demanded output', async () => {
      const s = await setup();
      const id = await openBounty(s, AND_4G, prop(AND_BOTH_HIGH_IS_LOW), parseEther('1'));
      const b = await s.court.read.getBounty([id]);
      expect(b.kind).to.equal(1);
      expect(b.specHash).to.equal(keccak256(AND_BOTH_HIGH_IS_LOW));
      expect(await s.court.read.rulesOf([b.specKey])).to.equal(AND_BOTH_HIGH_IS_LOW);

      // 0x01 doesn't match the rule's input pattern, so nothing is broken
      await s.court.write.commit([commitmentOf(id, '0x01', s.hunter.account.address, salt)], { account: s.hunter.account });
      await expect(s.court.write.reveal([id, '0x01', salt], { account: s.hunter.account })).to.be.rejectedWith('OutputsAgree');

      const rcpt = await claim(s, id, '0x03', s.thief); // AND(1,1)=1, the rule demands 0
      const ev = claimedEvent(s, rcpt);
      expect([ev.targetOut, ev.specOut]).to.deep.equal(['0x01', '0x00']);
      expect((await s.court.read.getBounty([id])).state).to.equal(2);
      console.log(`      reveal gas used (property): ${rcpt.gasUsed}`);
    });

    it('rejects malformed rules', async () => {
      const s = await setup();
      const open = (rules: Hex) =>
        s.court.write.open([AND_4G.cpu, AND_4G.id, prop(rules), zeroAddress, 1n, s.expiry], { value: 1n, account: s.funder.account });
      await expect(open('0x')).to.be.rejectedWith('BadRules'); // empty
      await expect(open('0x030301')).to.be.rejectedWith('BadRules'); // wrong length
      await expect(open('0x03030000')).to.be.rejectedWith('BadRules'); // constrains no output
      await expect(open('0x01030100')).to.be.rejectedWith('BadRules'); // value outside mask
      await expect(open('0x07070100')).to.be.rejectedWith('BadRules'); // mask on a padding input bit
      await expect(open('0x03030300')).to.be.rejectedWith('BadRules'); // mask on a padding output bit
    });
  });

  describe('USD₮0 stakes (M2)', () => {
    it('escrows and pays out an ERC-20 stake, fee in the same token', async () => {
      const s = await setup();
      const latest = await s.pub.getBlockNumber();
      let whale: Hex | undefined;
      const transfer = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');
      for (let to = latest; !whale && to > latest - 5000n; to -= 100n) {
        const logs = await s.pub.getLogs({ address: USDT0, event: transfer, fromBlock: to - 99n, toBlock: to });
        for (const l of logs) {
          const bal = await s.pub.readContract({ address: USDT0, abi: erc20Abi, functionName: 'balanceOf', args: [l.args.to!] });
          if (bal >= 10_000_000n) { whale = l.args.to!; break; }
        }
      }
      expect(whale, 'a USD₮0 holder with ≥ 10 USDT in recent blocks').to.not.equal(undefined);
      const w = await freshAccount(whale!);
      const STAKE = 10_000_000n; // 10 USD₮0
      await w.writeContract({ address: USDT0, abi: erc20Abi, functionName: 'transfer', args: [s.funder.account.address, STAKE] });
      await s.funder.writeContract({ address: USDT0, abi: erc20Abi, functionName: 'approve', args: [s.court.address, STAKE] });
      await expect(
        s.court.write.open([AND_4G.cpu, AND_4G.id, eq(NAND_A), USDT0, STAKE, s.expiry], { value: 1n, account: s.funder.account }),
      ).to.be.rejectedWith('BadStake'); // no OKB alongside a token stake
      await s.court.write.open([AND_4G.cpu, AND_4G.id, eq(NAND_A), USDT0, STAKE, s.expiry], { account: s.funder.account });
      const id = await s.court.read.bountyCount();
      expect((await s.court.read.getBounty([id])).token).to.equal(USDT0);
      const ck = await s.court.read.circuitKey([AND_4G.cpu, AND_4G.id]);
      expect(await s.court.read.bondedOf([ck, USDT0])).to.equal(STAKE);

      await claim(s, id, COUNTEREXAMPLE);
      const got = await s.pub.readContract({ address: USDT0, abi: erc20Abi, functionName: 'balanceOf', args: [s.hunter.account.address] });
      expect(got).to.equal(9_500_000n);
      expect(await s.court.read.feesAccrued([USDT0])).to.equal(500_000n);
      await s.court.write.sweepFees([USDT0]);
      const fee = await s.pub.readContract({ address: USDT0, abi: erc20Abi, functionName: 'balanceOf', args: [s.feeSink.account.address] });
      expect(fee).to.equal(500_000n);
    });
  });

  describe('owner-declared specs and statusOf (M2)', () => {
    it('only the circuit owner can declare, once; report turns Unbroken into Broken for free', async () => {
      const s = await setup();
      const ownerAddr = await s.pub.readContract({ address: AND_4G.cpu, abi: processorAbi, functionName: 'ownerOf', args: [AND_4G.id] });
      const owner = await freshAccount(ownerAddr);
      const spec = prop(AND_BOTH_HIGH_IS_LOW);
      await expect(s.court.write.declareSpec([AND_4G.cpu, AND_4G.id, spec], { account: s.funder.account })).to.be.rejectedWith('NotCircuitOwner');
      await expect(s.court.write.report([AND_4G.cpu, AND_4G.id, '0x03'], { account: s.hunter.account })).to.be.rejectedWith('NoDeclaredSpec');

      expect(await s.court.read.statusOf([AND_4G.cpu, AND_4G.id])).to.equal(Status.Unspecified);
      await s.court.write.declareSpec([AND_4G.cpu, AND_4G.id, spec], { account: owner.account });
      expect(await s.court.read.statusOf([AND_4G.cpu, AND_4G.id])).to.equal(Status.Unbroken);
      await expect(s.court.write.declareSpec([AND_4G.cpu, AND_4G.id, eq(NAND_A)], { account: owner.account })).to.be.rejectedWith('AlreadyDeclared');

      await expect(s.court.write.report([AND_4G.cpu, AND_4G.id, '0x02'], { account: s.hunter.account })).to.be.rejectedWith('OutputsAgree');
      await s.court.write.report([AND_4G.cpu, AND_4G.id, '0x03'], { account: s.hunter.account });
      expect(await s.court.read.statusOf([AND_4G.cpu, AND_4G.id])).to.equal(Status.Broken);
      const br = await s.court.read.breachOf([AND_4G.cpu, AND_4G.id, await s.court.read.specKeyOf([spec])]);
      expect([br.bountyId, br.input, getAddress(br.by)]).to.deep.equal([0n, '0x03', getAddress(s.hunter.account.address)]);
      await expect(s.court.write.report([AND_4G.cpu, AND_4G.id, '0x03'], { account: s.thief.account })).to.be.rejectedWith('AlreadyBroken');
    });

    it('a paid bounty against the declared spec also marks the circuit Broken', async () => {
      const s = await setup();
      const owner = await freshAccount(await s.pub.readContract({ address: AND_4G.cpu, abi: processorAbi, functionName: 'ownerOf', args: [AND_4G.id] }));
      await s.court.write.declareSpec([AND_4G.cpu, AND_4G.id, eq(NAND_A)], { account: owner.account });
      const id = await openAndVsNand(s);
      await claim(s, id, COUNTEREXAMPLE);
      expect(await s.court.read.statusOf([AND_4G.cpu, AND_4G.id])).to.equal(Status.Broken);
    });

    it('reports Mutated, and refuses to judge, once a declared netlist changes', async () => {
      const s = await setup();
      const owner = await freshAccount(await s.pub.readContract({ address: AND_4G.cpu, abi: processorAbi, functionName: 'ownerOf', args: [AND_4G.id] }));
      await s.court.write.declareSpec([AND_4G.cpu, AND_4G.id, eq(NAND_A)], { account: owner.account });
      const mutant = await hre.viem.deployContract('MutatedProcessor');
      await hre.network.provider.send('hardhat_setCode', [NAND_A.cpu, await s.pub.getCode({ address: mutant.address })]);
      expect(await s.court.read.statusOf([AND_4G.cpu, AND_4G.id])).to.equal(Status.Mutated);
      await expect(s.court.write.report([AND_4G.cpu, AND_4G.id, COUNTEREXAMPLE])).to.be.rejectedWith('Mutated');
      await resetFork();
    });
  });

  describe('GuardedVault: an integrator fails closed (M2)', () => {
    it('tapes out the guard, trusts it while Unbroken, and locks once a hunter breaks it', async () => {
      const s = await setup();
      const cpu = AND_4G.cpu;
      const designer = await freshAccount();
      const read = (functionName: any, args: any[] = []) => s.pub.readContract({ address: cpu, abi: processorAbi, functionName, args } as any) as any;

      // Tape out the buggy withdraw guard: transistors (ERC-1155 id 0) plus the processor fee.
      // Minting is sold out (supplyCap 1,000,000 reached), so the designer gets them from a holder.
      const transistors = (await read('transistors')) as Hex;
      await expect(
        designer.writeContract({ address: transistors, abi: transistorAbi, functionName: 'mint', args: [0n, 1n], value: parseEther('0.0005') }),
      ).to.be.rejectedWith('supply cap');
      const GATES = 7n;
      const holder = await freshAccount(TRANSISTOR_HOLDER);
      await holder.writeContract({ address: transistors, abi: transistorAbi, functionName: 'safeTransferFrom', args: [TRANSISTOR_HOLDER, designer.account.address, 0n, GATES, '0x'] });
      expect(await s.pub.readContract({ address: transistors, abi: transistorAbi, functionName: 'balanceOf', args: [designer.account.address, 0n] })).to.equal(GATES);
      const lastId = (await read('nextId')) as bigint; // the last assigned id, despite the name
      const tapeTx = await designer.writeContract({ address: cpu, abi: processorAbi, functionName: 'tapeout', args: [GUARD_NETLIST, 4, 1], value: await read('TAPEOUT_FEE') });
      const minted = (await s.pub.waitForTransactionReceipt({ hash: tapeTx })).logs
        .map((l) => { try { return decodeEventLog({ abi: processorAbi, data: l.data, topics: l.topics }); } catch { return null; } })
        .find((e) => e?.eventName === 'Transfer') as any;
      const guardId = minted.args.tokenId as bigint;
      expect(guardId).to.equal(lastId + 1n);
      expect(await read('nextId')).to.equal(guardId);
      expect(getAddress(await read('ownerOf', [guardId]))).to.equal(getAddress(designer.account.address));
      expect(await read('netlist', [guardId])).to.equal(GUARD_NETLIST);
      const left = await s.pub.readContract({ address: transistors, abi: transistorAbi, functionName: 'balanceOf', args: [designer.account.address, 0n] });
      console.log(`      tapeout burned ${GATES - left} transistors for ${GATES} gates`);

      // The designer declares what the guard is meant to do.
      await s.court.write.declareSpec([cpu, guardId, prop(GUARD_RULES)], { account: designer.account });
      const vault = await hre.viem.deployContract('GuardedVault', [s.court.address, cpu, guardId, parseEther('0.1')]);
      await vault.write.deposit({ value: parseEther('5'), account: s.funder.account });

      // Trusted: 3 units out, paused denies, and (the bug) 4 units also goes out.
      await vault.write.withdraw([3n], { account: s.funder.account });
      await vault.write.setPaused([true]);
      await expect(vault.write.withdraw([1n], { account: s.funder.account })).to.be.rejectedWith('DeniedByGuard');
      await vault.write.setPaused([false]);
      await vault.write.withdraw([4n], { account: s.funder.account });

      // A hunter claims a bounty on the declared spec with the solver's input 0x08.
      const id = await openBounty(s, { cpu, id: guardId }, prop(GUARD_RULES), parseEther('1'));
      const ev = claimedEvent(s, await claim(s, id, '0x08'));
      expect([ev.targetOut, ev.specOut]).to.deep.equal(['0x01', '0x00']);
      expect(await s.court.read.statusOf([cpu, guardId])).to.equal(Status.Broken);

      // The vault now fails closed: no withdrawal of any size goes through the broken guard.
      await expect(vault.write.withdraw([1n], { account: s.funder.account })).to.be.rejectedWith('GuardNotTrusted');
    });

    it('refuses a guard that has no declared spec', async () => {
      const s = await setup();
      const vault = await hre.viem.deployContract('GuardedVault', [s.court.address, AND_4G.cpu, AND_4G.id, 1n]);
      await expect(vault.write.withdraw([0n], { account: s.funder.account })).to.be.rejectedWith('GuardNotTrusted');
    });
  });
});
