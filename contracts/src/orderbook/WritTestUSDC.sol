// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";

/// @title WritTestUSDC
/// @notice Test cash for the isolated orderbook prototype on GIWA Sepolia.
///
/// Supply has exactly three sources, each with its own event:
///   1. GenesisMint: once, at deployment, to the team treasury.
///   2. FaucetMint: a fixed amount per beneficiary per interval. `faucet()` mints
///      to the caller; `faucetFor()` is the sponsored path that only the bound
///      clearing contract can call. Both share one quota per beneficiary.
///   3. DeficitMint: only the clearing contract, only when a series finalizes
///      with an uncovered test deficit.
/// There is no owner mint and no free-amount mint.
contract WritTestUSDC is ERC20Permit {
    uint256 public constant GIWA_SEPOLIA_CHAIN_ID = 91342;
    uint256 public constant GENESIS_AMOUNT = 5_000_000e6;
    uint256 public constant FAUCET_AMOUNT = 25_000e6;
    uint256 public constant FAUCET_INTERVAL = 24 hours;

    address public immutable deployer;
    /// @notice The only contract allowed to call `faucetFor` and `mintDeficit`.
    address public clearing;

    mapping(address => uint256) public lastFaucetAt;

    event GenesisMint(address indexed treasury, uint256 amount);
    event FaucetMint(address indexed beneficiary, address indexed to, uint256 amount);
    event DeficitMint(address indexed to, uint256 amount);
    event ClearingBound(address indexed clearing);

    error WrongChain();
    error NotDeployer();
    error AlreadyBound();
    error OnlyClearing();
    error ZeroAddress();
    error FaucetCooldown(uint256 availableAt);

    constructor(address treasury) ERC20("Writ Orderbook Test USDC", "tUSDC") ERC20Permit("Writ Orderbook Test USDC") {
        if (block.chainid != GIWA_SEPOLIA_CHAIN_ID) revert WrongChain();
        if (treasury == address(0)) revert ZeroAddress();
        deployer = msg.sender;
        _mint(treasury, GENESIS_AMOUNT);
        emit GenesisMint(treasury, GENESIS_AMOUNT);
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    /// @notice Bind the clearing contract. Once, by the deployer; never changes.
    function bindClearing(address clearing_) external {
        if (msg.sender != deployer) revert NotDeployer();
        if (clearing != address(0)) revert AlreadyBound();
        if (clearing_ == address(0)) revert ZeroAddress();
        clearing = clearing_;
        emit ClearingBound(clearing_);
    }

    /// @notice Mint the fixed faucet amount to the caller.
    function faucet() external {
        _claim(msg.sender);
        _mint(msg.sender, FAUCET_AMOUNT);
        emit FaucetMint(msg.sender, msg.sender, FAUCET_AMOUNT);
    }

    /// @notice Sponsored faucet: mint to the clearing contract on behalf of
    /// `beneficiary`, against the beneficiary's own quota.
    function faucetFor(address beneficiary) external returns (uint256) {
        if (msg.sender != clearing || clearing == address(0)) revert OnlyClearing();
        _claim(beneficiary);
        _mint(msg.sender, FAUCET_AMOUNT);
        emit FaucetMint(beneficiary, msg.sender, FAUCET_AMOUNT);
        return FAUCET_AMOUNT;
    }

    /// @notice Mint an uncovered series deficit to the clearing contract.
    function mintDeficit(uint256 amount) external {
        if (msg.sender != clearing || clearing == address(0)) revert OnlyClearing();
        _mint(msg.sender, amount);
        emit DeficitMint(msg.sender, amount);
    }

    /// @notice Seconds until `beneficiary` may claim again (0 when claimable now).
    function faucetCooldown(address beneficiary) external view returns (uint256) {
        uint256 last = lastFaucetAt[beneficiary];
        if (last == 0) return 0;
        uint256 ready = last + FAUCET_INTERVAL;
        return block.timestamp >= ready ? 0 : ready - block.timestamp;
    }

    function _claim(address beneficiary) private {
        uint256 last = lastFaucetAt[beneficiary];
        if (last != 0 && block.timestamp < last + FAUCET_INTERVAL) revert FaucetCooldown(last + FAUCET_INTERVAL);
        lastFaucetAt[beneficiary] = block.timestamp;
    }
}
