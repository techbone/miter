// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ITapeOutProcessor} from "../ITapeOut.sol";
import {MiterCourt} from "../MiterCourt.sol";

/// @title GuardedVault: an integrator that fails closed on a broken circuit.
/// @notice Withdrawals are approved by a TapeOut guard circuit (in[0] = paused,
///         in[1..3] = amount in units, out[0] = allow). Before trusting the guard the
///         vault asks Miter whether it still meets its owner-declared spec. Unbroken
///         means go. Anything else (no spec, Broken, Mutated) means stop.
/// @dev    Example only. One line of integration is the point: see `withdraw`.
contract GuardedVault {
    MiterCourt public immutable miter;
    address public immutable guardCpu;
    uint64 public immutable guardId;
    uint256 public immutable unit;
    address public immutable admin;

    bool public paused;
    mapping(address => uint256) public balanceOf;

    event Deposited(address indexed who, uint256 amount);
    event Withdrew(address indexed who, uint256 units, uint256 amount);

    error GuardNotTrusted(MiterCourt.Status status);
    error DeniedByGuard();
    error TooManyUnits();
    error NotAdmin();
    error TransferFailed();

    constructor(MiterCourt _miter, address _guardCpu, uint64 _guardId, uint256 _unit) {
        miter = _miter;
        guardCpu = _guardCpu;
        guardId = _guardId;
        unit = _unit;
        admin = msg.sender;
    }

    function setPaused(bool p) external {
        if (msg.sender != admin) revert NotAdmin();
        paused = p;
    }

    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
        emit Deposited(msg.sender, msg.value);
    }

    function withdraw(uint256 units) external {
        // The integration: trust the guard only while Miter says it meets its spec.
        MiterCourt.Status s = miter.statusOf(guardCpu, guardId);
        if (s != MiterCourt.Status.Unbroken) revert GuardNotTrusted(s);

        if (units > 7) revert TooManyUnits();
        bytes memory input = new bytes(1);
        input[0] = bytes1(uint8((paused ? 1 : 0) | (units << 1)));
        bytes memory out = ITapeOutProcessor(guardCpu).eval(guardId, input);
        if (uint8(out[0]) & 1 == 0) revert DeniedByGuard();

        uint256 amount = units * unit;
        balanceOf[msg.sender] -= amount;
        emit Withdrew(msg.sender, units, amount);
        (bool ok,) = msg.sender.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }
}
