// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ITapeOutProcessor, ITapeOutFactory} from "./ITapeOut.sol";

interface IERC20Min {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address who) external view returns (uint256);
}

/// @title MiterCourt: correctness bounties for TapeOut circuits that need no judge.
/// @notice A funder stakes OKB or any ERC-20 (USDT) that a target circuit meets a spec.
///         A spec is either another circuit (Equivalence: same outputs on every input) or
///         a list of rules (Property: "whenever these input bits are set, these output bits
///         must read so"). Anyone who reveals an input that breaks the spec is paid, after
///         this contract re-runs the target on its real processor via `eval`.
///
///         A circuit's NFT owner may declare one canonical spec for it, once. `statusOf`
///         then tells any integrator whether the circuit is Unbroken, Broken against that
///         spec, or Mutated (its netlist changed since the declaration). Breaking a
///         declared circuit needs no bounty: `report` records the breach for free.
///
///         No owner, no upgrades, no admin path to the escrow.
/// @dev    Unaudited. Intended for demo-sized stakes.
contract MiterCourt {
    enum Kind { Equivalence, Property }
    enum State { None, Open, Paid, Voided, Withdrawn }
    /// Unspecified: no canonical spec. Unbroken: declared, no breach known.
    /// Broken: an input breaks the declared spec. Mutated: a netlist changed since declaring.
    enum Status { Unspecified, Unbroken, Broken, Mutated }

    /// @notice A spec as passed in. Equivalence uses cpu/id. Property uses rules, where each
    ///         rule is inMask‖inVal‖outMask‖outVal (byte lengths ceil(nIn/8), ceil(nIn/8),
    ///         ceil(nOut/8), ceil(nOut/8), bits LSB first as in TAP-02). A rule is broken by an
    ///         input x with (x & inMask) == inVal and (eval(x) & outMask) != outVal.
    struct Spec {
        Kind kind;
        address cpu;
        uint64 id;
        bytes rules;
    }

    struct Bounty {
        address funder;
        uint96 amount;
        address token; // address(0) = native OKB
        Kind kind;
        State state;
        uint40 expiry;
        address target;
        uint64 targetId;
        address spec; // Equivalence only
        uint64 specId;
        bytes32 targetHash; // keccak256(netlist) pinned at open
        bytes32 specHash; // keccak256(spec netlist), or keccak256(rules) for Property
        bytes32 specKey;
        uint32 nIn;
        uint32 nOut;
        uint64 openedBlock; // lets clients fetch events at an exact block (public RPCs cap log ranges)
        uint64 settledBlock; // block of claim, void or withdrawal
        address hunter;
    }

    struct Declaration {
        bytes32 specKey;
        bytes32 targetHash;
        bytes32 specHash;
        address declaredBy;
        uint64 atBlock;
    }

    struct Breach {
        uint64 atBlock; // 0 = none
        uint64 bountyId; // 0 = a free report
        address by;
        bytes32 targetHash;
        bytes32 specHash;
        bytes input;
    }

    ITapeOutFactory public immutable factory;
    address public immutable feeRecipient;
    uint16 public immutable feeBps;

    uint256 public constant MIN_DURATION = 10 minutes;
    uint256 public constant MIN_COMMIT_AGE = 1; // blocks between commit and reveal
    uint256 public constant MAX_RULES = 32;

    uint256 public bountyCount;
    mapping(uint256 => Bounty) internal _bounties;
    mapping(uint256 => bytes) public counterexampleOf;
    mapping(bytes32 => uint256) public commitBlock;
    /// @notice Rules of every Property spec ever used, by specKey.
    mapping(bytes32 => bytes) public rulesOf;
    /// @notice Open stake behind a circuit, by circuitKey and token.
    mapping(bytes32 => mapping(address => uint256)) public bondedOf;
    mapping(address => uint256) public feesAccrued;
    mapping(bytes32 => Declaration) internal _declared; // circuitKey →
    mapping(bytes32 => Breach) internal _breaches; // keccak(circuitKey, specKey) → first breach

    uint256 private _lock = 1;

    event BountyOpened(
        uint256 indexed id, address indexed funder, address indexed target, uint64 targetId, Kind kind,
        bytes32 specKey, address token, uint256 amount, uint40 expiry
    );
    event SpecDeclared(address indexed cpu, uint64 indexed id, bytes32 specKey, Kind kind, address spec, uint64 specId, bytes rules);
    event Committed(bytes32 indexed commitment, address indexed hunter, uint256 blockNumber);
    /// @dev For Property bounties `specOut` is the output the violated rule demanded.
    event Claimed(
        uint256 indexed id, address indexed hunter, bytes input, bytes targetOut, bytes specOut, uint256 paid, uint256 fee
    );
    event CircuitBroken(address indexed target, uint64 indexed targetId, bytes32 indexed specKey, uint256 bountyId, address by, bytes input);
    event Voided(uint256 indexed id, bytes32 targetHashNow, bytes32 specHashNow);
    event Withdrawn(uint256 indexed id, address indexed funder, uint256 amount);

    error NotProcessor(address cpu);
    error PinMismatch();
    error Stateful();
    error SameCircuit();
    error BadRules();
    error BadStake();
    error BadExpiry();
    error NotOpen();
    error AlreadyCommitted();
    error CommitTooFresh();
    error UnknownCommitment();
    error BadInputLength();
    error OutputsAgree();
    error NotFunder();
    error NotWithdrawable();
    error TransferFailed();
    error NotCircuitOwner();
    error AlreadyDeclared();
    error NoDeclaredSpec();
    error Mutated();
    error AlreadyBroken();
    error Reentrant();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrant();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(ITapeOutFactory _factory, address _feeRecipient, uint16 _feeBps) {
        require(_feeBps <= 1000, "fee > 10%");
        factory = _factory;
        feeRecipient = _feeRecipient;
        feeBps = _feeBps;
    }

    // ------------------------------------------------------------------ views

    function circuitKey(address cpu, uint64 id) public pure returns (bytes32) {
        return keccak256(abi.encode(cpu, id));
    }

    function specKeyOf(Spec calldata s) public pure returns (bytes32) {
        return s.kind == Kind.Equivalence
            ? keccak256(abi.encode(Kind.Equivalence, s.cpu, s.id))
            : keccak256(abi.encode(Kind.Property, keccak256(s.rules)));
    }

    function commitmentOf(uint256 id, bytes calldata input, address hunter, bytes32 salt) public pure returns (bytes32) {
        return keccak256(abi.encode(id, input, hunter, salt));
    }

    function getBounty(uint256 id) external view returns (Bounty memory) {
        return _bounties[id];
    }

    function netlistHash(address cpu, uint64 id) public view returns (bytes32) {
        return keccak256(ITapeOutProcessor(cpu).netlist(id));
    }

    function declarationOf(address cpu, uint64 id) external view returns (Declaration memory) {
        return _declared[circuitKey(cpu, id)];
    }

    function breachOf(address cpu, uint64 id, bytes32 specKey) external view returns (Breach memory) {
        return _breaches[keccak256(abi.encode(circuitKey(cpu, id), specKey))];
    }

    /// @notice The one call an integrator needs. Fail closed on anything but Unbroken.
    function statusOf(address cpu, uint64 id) public view returns (Status) {
        Declaration storage d = _declared[circuitKey(cpu, id)];
        if (d.atBlock == 0) return Status.Unspecified;
        if (netlistHash(cpu, id) != d.targetHash || _specHashNow(d.specKey) != d.specHash) return Status.Mutated;
        Breach storage br = _breaches[keccak256(abi.encode(circuitKey(cpu, id), d.specKey))];
        if (br.atBlock != 0 && br.targetHash == d.targetHash && br.specHash == d.specHash) return Status.Broken;
        return Status.Unbroken;
    }

    // ---------------------------------------------------------- canonical spec

    /// @notice The circuit's owner says what it is meant to compute. Once, forever: a later
    ///         breach can't be escaped by redeclaring. Pins both netlist hashes.
    function declareSpec(address cpu, uint64 id, Spec calldata spec) external {
        if (!factory.isCPU(cpu)) revert NotProcessor(cpu);
        if (ITapeOutProcessor(cpu).ownerOf(id) != msg.sender) revert NotCircuitOwner();
        bytes32 ck = circuitKey(cpu, id);
        if (_declared[ck].atBlock != 0) revert AlreadyDeclared();
        (bytes32 key, bytes32 specHash,,) = _checkSpec(cpu, id, spec);
        _declared[ck] = Declaration(key, netlistHash(cpu, id), specHash, msg.sender, uint64(block.number));
        emit SpecDeclared(cpu, id, key, spec.kind, spec.cpu, spec.id, spec.rules);
    }

    /// @notice Record a breach of a circuit's declared spec. No stake, so no commit-reveal.
    function report(address cpu, uint64 id, bytes calldata input) external {
        Declaration storage d = _declared[circuitKey(cpu, id)];
        if (d.atBlock == 0) revert NoDeclaredSpec();
        if (netlistHash(cpu, id) != d.targetHash || _specHashNow(d.specKey) != d.specHash) revert Mutated();
        bytes32 bk = keccak256(abi.encode(circuitKey(cpu, id), d.specKey));
        Breach storage br = _breaches[bk];
        if (br.atBlock != 0 && br.targetHash == d.targetHash && br.specHash == d.specHash) revert AlreadyBroken();
        (uint32 nIn,,) = _pins(cpu, id);
        if (input.length != (uint256(nIn) + 7) / 8) revert BadInputLength();
        (bool broken,,) = _judge(cpu, id, d.specKey, input);
        if (!broken) revert OutputsAgree();
        _recordBreach(bk, cpu, id, d.specKey, 0, d.targetHash, d.specHash, input);
    }

    // --------------------------------------------------------------- funding

    /// @notice Stake `amount` of `token` (address(0) = OKB, sent as msg.value) that `target`
    ///         meets `spec` on every input, until `expiry`.
    function open(address target, uint64 targetId, Spec calldata spec, address token, uint256 amount, uint40 expiry)
        external payable nonReentrant returns (uint256 id)
    {
        if (expiry < block.timestamp + MIN_DURATION) revert BadExpiry();
        (bytes32 key, bytes32 specHash, uint32 nIn, uint32 nOut) = _checkSpec(target, targetId, spec);
        uint256 got = _pull(token, amount);

        id = ++bountyCount;
        Bounty storage b = _bounties[id];
        b.funder = msg.sender;
        b.amount = uint96(got);
        b.token = token;
        b.kind = spec.kind;
        b.state = State.Open;
        b.expiry = expiry;
        b.target = target;
        b.targetId = targetId;
        b.spec = spec.cpu;
        b.specId = spec.id;
        b.targetHash = netlistHash(target, targetId);
        b.specHash = specHash;
        b.specKey = key;
        b.nIn = nIn;
        b.nOut = nOut;
        b.openedBlock = uint64(block.number);
        bondedOf[circuitKey(target, targetId)][token] += got;
        emit BountyOpened(id, msg.sender, target, targetId, spec.kind, key, token, got, expiry);
    }

    /// @notice Funder reclaims an unbroken stake after expiry, or a voided one at any time.
    function withdraw(uint256 id) external nonReentrant {
        Bounty storage b = _bounties[id];
        if (b.funder != msg.sender) revert NotFunder();
        bool expired = b.state == State.Open && block.timestamp > b.expiry;
        if (!expired && b.state != State.Voided) revert NotWithdrawable();
        if (expired) bondedOf[circuitKey(b.target, b.targetId)][b.token] -= b.amount;
        b.state = State.Withdrawn;
        b.settledBlock = uint64(block.number);
        uint256 amount = b.amount;
        emit Withdrawn(id, msg.sender, amount);
        _send(b.token, msg.sender, amount);
    }

    // ------------------------------------------------------------- claiming

    /// @notice Step 1: commit to keccak256(abi.encode(id, input, msg.sender, salt)).
    /// @dev Binding the hunter's address means a copied reveal is worthless to anyone else.
    function commit(bytes32 commitment) external {
        if (commitBlock[commitment] != 0) revert AlreadyCommitted();
        commitBlock[commitment] = block.number;
        emit Committed(commitment, msg.sender, block.number);
    }

    /// @notice Step 2 (a later block): reveal the input. The contract evaluates the target
    ///         (and the spec circuit) on their processors and pays if the spec is broken.
    function reveal(uint256 id, bytes calldata input, bytes32 salt) external nonReentrant {
        Bounty storage b = _bounties[id];
        if (b.state != State.Open) revert NotOpen();
        _consumeCommitment(commitmentOf(id, input, msg.sender, salt));
        if (input.length != (uint256(b.nIn) + 7) / 8) revert BadInputLength();
        if (_voidIfMutated(id, b)) return;

        (bool broken, bytes memory tOut, bytes memory sOut) = _judge(b.target, b.targetId, b.specKey, input);
        if (!broken) revert OutputsAgree();
        _settle(id, b, input, tOut, sOut);
    }

    /// @notice Anyone may push accrued protocol fees to the fixed recipient.
    function sweepFees(address token) external nonReentrant {
        uint256 f = feesAccrued[token];
        feesAccrued[token] = 0;
        _send(token, feeRecipient, f);
    }

    // ------------------------------------------------------------- internals

    /// @dev Spec circuits for Equivalence specs, by specKey (set when first checked).
    mapping(bytes32 => address) internal _specCpu;
    mapping(bytes32 => uint64) internal _specId;

    function _checkSpec(address target, uint64 targetId, Spec calldata spec)
        private returns (bytes32 key, bytes32 specHash, uint32 nIn, uint32 nOut)
    {
        uint32 nState;
        (nIn, nOut, nState) = _pins(target, targetId);
        if (nState != 0) revert Stateful();
        key = specKeyOf(spec);
        if (spec.kind == Kind.Equivalence) {
            if (target == spec.cpu && targetId == spec.id) revert SameCircuit();
            (uint32 sIn, uint32 sOut, uint32 sState) = _pins(spec.cpu, spec.id);
            if (sIn != nIn || sOut != nOut) revert PinMismatch();
            if (sState != 0) revert Stateful();
            _specCpu[key] = spec.cpu;
            _specId[key] = spec.id;
            specHash = netlistHash(spec.cpu, spec.id);
        } else {
            _checkRules(spec.rules, nIn, nOut);
            if (rulesOf[key].length == 0) rulesOf[key] = spec.rules;
            specHash = keccak256(spec.rules);
        }
    }

    /// @dev Returns (nIn, nOut, nState). Reverts unless `cpu` is a registered processor.
    function _pins(address cpu, uint64 id) private view returns (uint32, uint32, uint32) {
        if (!factory.isCPU(cpu)) revert NotProcessor(cpu);
        (uint32 nIn, uint32 nOut, uint32 nState,) = ITapeOutProcessor(cpu).circuitInfo(id);
        return (nIn, nOut, nState);
    }

    function _checkRules(bytes calldata rules, uint32 nIn, uint32 nOut) private pure {
        uint256 inB = (uint256(nIn) + 7) / 8;
        uint256 outB = (uint256(nOut) + 7) / 8;
        uint256 len = 2 * inB + 2 * outB;
        if (rules.length == 0 || rules.length % len != 0 || rules.length / len > MAX_RULES) revert BadRules();
        uint8 inPad = uint8(0xff) << uint8(nIn % 8 == 0 ? 8 : nIn % 8); // padding bits of the last byte
        uint8 outPad = uint8(0xff) << uint8(nOut % 8 == 0 ? 8 : nOut % 8);
        if (nIn % 8 == 0) inPad = 0;
        if (nOut % 8 == 0) outPad = 0;
        for (uint256 base = 0; base < rules.length; base += len) {
            bool anyOut;
            for (uint256 k = 0; k < inB; k++) {
                uint8 m = uint8(rules[base + k]);
                uint8 v = uint8(rules[base + inB + k]);
                if (v & ~m != 0) revert BadRules();
                if (k == inB - 1 && m & inPad != 0) revert BadRules();
            }
            for (uint256 k = 0; k < outB; k++) {
                uint8 m = uint8(rules[base + 2 * inB + k]);
                uint8 v = uint8(rules[base + 2 * inB + outB + k]);
                if (v & ~m != 0) revert BadRules();
                if (k == outB - 1 && m & outPad != 0) revert BadRules();
                if (m != 0) anyOut = true;
            }
            if (!anyOut) revert BadRules(); // a rule that constrains no output can't be broken
        }
    }

    function _specHashNow(bytes32 key) private view returns (bytes32) {
        address cpu = _specCpu[key];
        return cpu == address(0) ? keccak256(rulesOf[key]) : netlistHash(cpu, _specId[key]);
    }

    /// @dev Runs the target on its processor and checks it against the spec.
    function _judge(address target, uint64 targetId, bytes32 key, bytes calldata input)
        private view returns (bool broken, bytes memory tOut, bytes memory sOut)
    {
        tOut = ITapeOutProcessor(target).eval(targetId, input);
        address cpu = _specCpu[key];
        if (cpu != address(0)) {
            sOut = ITapeOutProcessor(cpu).eval(_specId[key], input);
            broken = keccak256(tOut) != keccak256(sOut);
        } else {
            (broken, sOut) = _violatedRule(rulesOf[key], input, tOut);
        }
    }

    /// @dev First rule whose input pattern matches and whose output constraint fails.
    ///      Returns the output that rule demanded (tOut with the masked bits forced).
    function _violatedRule(bytes memory rules, bytes calldata input, bytes memory out)
        private pure returns (bool, bytes memory demanded)
    {
        uint256 inB = input.length;
        uint256 outB = out.length;
        uint256 len = 2 * inB + 2 * outB;
        for (uint256 base = 0; base < rules.length; base += len) {
            bool matches = true;
            for (uint256 k = 0; k < inB && matches; k++) {
                if (uint8(input[k]) & uint8(rules[base + k]) != uint8(rules[base + inB + k])) matches = false;
            }
            if (!matches) continue;
            bool bad;
            demanded = new bytes(outB);
            for (uint256 k = 0; k < outB; k++) {
                uint8 m = uint8(rules[base + 2 * inB + k]);
                uint8 v = uint8(rules[base + 2 * inB + outB + k]);
                uint8 o = uint8(out[k]);
                if (o & m != v) bad = true;
                demanded[k] = bytes1((o & ~m) | v);
            }
            if (bad) return (true, demanded);
        }
        return (false, "");
    }

    function _consumeCommitment(bytes32 c) private {
        uint256 cb = commitBlock[c];
        if (cb == 0) revert UnknownCommitment();
        if (block.number < cb + MIN_COMMIT_AGE) revert CommitTooFresh();
        delete commitBlock[c];
    }

    /// @dev The factory is not sealed: if a netlist changed since open, the bond no longer
    ///      refers to the logic it was posted on. Void instead of judging.
    function _voidIfMutated(uint256 id, Bounty storage b) private returns (bool) {
        bytes32 tNow = netlistHash(b.target, b.targetId);
        bytes32 sNow = _specHashNow(b.specKey);
        if (tNow == b.targetHash && sNow == b.specHash) return false;
        b.state = State.Voided;
        b.settledBlock = uint64(block.number);
        bondedOf[circuitKey(b.target, b.targetId)][b.token] -= b.amount;
        emit Voided(id, tNow, sNow);
        return true;
    }

    function _settle(uint256 id, Bounty storage b, bytes calldata input, bytes memory tOut, bytes memory sOut) private {
        uint256 amount = b.amount;
        uint256 fee = (amount * feeBps) / 10_000;
        b.state = State.Paid;
        b.hunter = msg.sender;
        b.settledBlock = uint64(block.number);
        counterexampleOf[id] = input;
        bondedOf[circuitKey(b.target, b.targetId)][b.token] -= amount;
        feesAccrued[b.token] += fee;
        bytes32 bk = keccak256(abi.encode(circuitKey(b.target, b.targetId), b.specKey));
        Breach storage br = _breaches[bk];
        if (br.atBlock == 0 || br.targetHash != b.targetHash || br.specHash != b.specHash) {
            _recordBreach(bk, b.target, b.targetId, b.specKey, id, b.targetHash, b.specHash, input);
        }
        emit Claimed(id, msg.sender, input, tOut, sOut, amount - fee, fee);
        _send(b.token, msg.sender, amount - fee);
    }

    function _recordBreach(
        bytes32 bk, address cpu, uint64 id, bytes32 specKey, uint256 bountyId, bytes32 tHash, bytes32 sHash, bytes calldata input
    ) private {
        _breaches[bk] = Breach(uint64(block.number), uint64(bountyId), msg.sender, tHash, sHash, input);
        emit CircuitBroken(cpu, id, specKey, bountyId, msg.sender, input);
    }

    function _pull(address token, uint256 amount) private returns (uint256 got) {
        if (token == address(0)) {
            if (msg.value != amount) revert BadStake();
            got = amount;
        } else {
            if (msg.value != 0) revert BadStake();
            uint256 before = IERC20Min(token).balanceOf(address(this));
            _call(token, abi.encodeCall(IERC20Min.transferFrom, (msg.sender, address(this), amount)));
            got = IERC20Min(token).balanceOf(address(this)) - before; // fee-on-transfer safe
        }
        if (got == 0 || got > type(uint96).max) revert BadStake();
    }

    function _send(address token, address to, uint256 amount) private {
        if (amount == 0) return;
        if (token == address(0)) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else {
            _call(token, abi.encodeCall(IERC20Min.transfer, (to, amount)));
        }
    }

    /// @dev Tolerates tokens that return nothing (classic USDT).
    function _call(address token, bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool))) || token.code.length == 0) revert TransferFailed();
    }
}
