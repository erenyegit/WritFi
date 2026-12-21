// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {IOracleAdapter} from "./interfaces/IOracleAdapter.sol";
import {OptionMath} from "./libraries/OptionMath.sol";

/// @title WritOptions
/// @notice Physically settled, fully collateralized options desk on GIWA.
///
/// Two products, and in both the writer is paid upfront in USDC for committing
/// to a price they already believe in:
///
///  - Cash-secured put: lock `strike * qty` USDC. Below the strike at expiry you
///    buy `qty` of the underlying at the strike, which is the price you named.
///  - Covered call: lock `qty` of the underlying. Above the strike at expiry it
///    is sold at the strike, again the price you named.
///
/// Physical settlement is the point rather than an implementation detail. The
/// product promise is "get paid for a price you would be happy to trade at", and
/// only delivery actually keeps that promise: a cash difference leaves the writer
/// with neither the asset they wanted nor the price they set.
///
/// Because delivery is real, the counterparty must already hold what it may owe.
/// Writing an option reserves that side out of the maker's own inventory, so a
/// position can never be opened that its counterparty could not honour.
///
/// The protocol is not the counterparty. Makers hold their own balances here and
/// sign their own quotes; this contract matches and settles between them and the
/// writer, and never takes a side. One maker or twenty, the code path is the
/// same. Two invariants hold at all times, one per asset:
///
///   usdc.balanceOf(this) == makerUsdcFree + makerUsdcReserved + writerUsdcCollateral
///   btc.balanceOf(this)  == makerBtcFree  + makerBtcReserved  + writerBtcCollateral
///
/// Pricing is off-chain (Black-Scholes over a vol surface); quotes are EIP-712
/// signed by the quoting maker's signer and verified here. Settlement reads the
/// expiry price from a pluggable oracle adapter (Pyth, first tick after expiry).
///
/// Trust assumptions, stated so they can be checked:
///  - Makers are allowlisted by the owner, so the set is permissioned even
///    though the accounting is not.
///  - A maker's signer prices that maker's own risk. Only the maker can rotate
///    it, and the maker can cap the premium any quote may pay per BTC, which
///    bounds what a leaked signing key could give away.
///  - Changing the oracle is announced on-chain and takes effect only after
///    ORACLE_DELAY, so nobody can swap the price source under open positions.
///  - After `fallbackDelay` (at least a day) past expiry the owner may settle
///    with a manual price, as an oracle-outage escape hatch.
///
/// Early close. Before expiry a writer may buy the option back from the maker
/// it was sold to, at a price that maker's signer quotes (`CloseQuote`). One
/// transaction pays the maker, ends the delivery obligation on both sides and
/// returns the collateral. Only the whole position closes. Each maker decides
/// whether it quotes closes and when (`setCloseTerms`): a close opens a
/// minimum delay after the write and stops a cutoff before expiry, so it never
/// races the fixing. The delay also bounds a leaked signer: without it, a
/// position written at a high premium and closed at once would hand the
/// reserve straight back for the next write. A close is refused while the
/// market is paused; settlement is not.
contract WritOptions is EIP712, Ownable, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ---------------------------------------------------------------- types

    enum PositionState {
        None,
        Open,
        Settled,
        /// @dev Bought back by the writer before expiry: never settled.
        Closed
    }

    struct Position {
        address writer;
        /// @dev Whose inventory backs this position, and who it settles against.
        address maker;
        bool isPut;
        uint64 strike; // USD, 1e8
        uint64 qty; // underlying, 1e8
        uint64 expiry; // unix seconds
        /// @dev USDC (1e6) for puts, underlying (1e8) for covered calls.
        uint128 collateral;
        uint128 premium; // USDC, 1e6 — always USDC
        uint64 settlementPrice; // USD, 1e8 — set at settlement
        bool assigned; // set at settlement: did the two sides swap
        PositionState state;
    }

    /// @notice A maker's offer for one option write, EIP-712 signed by that maker's signer.
    struct Quote {
        address writer;
        address maker;
        bool isPut;
        uint64 strike;
        uint64 qty;
        uint64 expiry;
        uint128 premium; // USDC paid to the writer on execution
        uint64 quoteDeadline; // quote is invalid after this timestamp
        uint256 nonce; // single-use
    }

    bytes32 public constant QUOTE_TYPEHASH = keccak256(
        "Quote(address writer,address maker,bool isPut,uint64 strike,uint64 qty,uint64 expiry,uint128 premium,uint64 quoteDeadline,uint256 nonce)"
    );

    /// @notice A maker's price to buy one open position back from its writer,
    /// EIP-712 signed by the signer of the maker the position was written against.
    /// @dev Paid in USDC (a put: out of its cash collateral; a call: from the
    /// writer's wallet), or for a covered call in BTC out of its collateral. In
    /// BTC, `costUsdc` is still the price, and `costBtc` is it converted at
    /// `btcPrice`, rounded up: both are kept with the close.
    struct CloseQuote {
        uint256 positionId;
        address writer;
        address maker;
        bool payInBtc;
        uint128 costUsdc; // USDC (1e6): paid, or the USDC value of the BTC paid
        uint64 costBtc; // underlying (1e8) taken from a call's collateral; 0 in USDC
        uint64 btcPrice; // USD (1e8) per BTC the BTC amount was converted at; 0 in USDC
        uint64 quoteDeadline; // quote is invalid after this timestamp
        uint256 nonce; // single-use, shared with the maker's write quotes
    }

    bytes32 public constant CLOSE_QUOTE_TYPEHASH = keccak256(
        "CloseQuote(uint256 positionId,address writer,address maker,bool payInBtc,uint128 costUsdc,uint64 costBtc,uint64 btcPrice,uint64 quoteDeadline,uint256 nonce)"
    );

    /// @notice What a close cost, kept with the position it closed.
    struct CloseRecord {
        uint64 closedAt;
        bool paidInBtc;
        uint128 costUsdc;
        uint64 costBtc;
        uint64 btcPrice;
    }

    /// @notice When a maker's positions may close: from `minDelay` after the
    /// write until `cutoff` before expiry.
    struct CloseWindow {
        uint64 minDelay;
        uint64 cutoff;
    }

    /// @notice A maker's own close terms. A position whose tenor at the write
    /// (expiry - write time) is under `shortTenor` uses the `short` window, the
    /// rest the `normal` one; a `shortTenor` of 0 puts every position on `normal`.
    struct CloseTerms {
        bool enabled;
        uint64 shortTenor;
        CloseWindow normal;
        CloseWindow short_;
    }

    // ---------------------------------------------------------------- state

    IERC20 public immutable usdc;
    /// @notice The underlying that a covered call posts and a put delivers.
    IERC20 public immutable btc;
    IOracleAdapter public oracle;

    /// @notice A counterparty's own book. Reserved amounts are already promised
    /// to open positions and are not withdrawable.
    struct MakerAccount {
        address signer;
        uint128 usdcFree;
        uint128 usdcReserved;
        uint128 btcFree;
        uint128 btcReserved;
        bool active;
        /// @dev Most premium (USDC 1e6) this maker pays per 1 BTC of size; 0 means
        /// no cap. Set by the maker, so a leaked signer cannot lift it.
        uint128 maxPremiumPerBtc;
    }

    mapping(address => MakerAccount) public makers;

    /// @notice How long a proposed oracle waits before it can take over.
    uint64 public constant ORACLE_DELAY = 1 days;
    /// @notice The manual settlement hatch can never open sooner than this.
    uint64 public constant MIN_FALLBACK_DELAY = 1 days;

    IOracleAdapter public pendingOracle;
    uint64 public pendingOracleReadyAt;

    uint64 public minTenor = 20 minutes;
    uint64 public maxTenor = 30 days;
    /// @notice The longest close delay, cutoff or short tenor a maker may set:
    /// a mistyped value cannot push a window past any position's life.
    uint64 public constant MAX_CLOSE_PERIOD = 30 days;
    uint64 public fallbackDelay = 3 days;
    /// @dev Both products are sized by their cash leg, so one set of caps covers
    /// them and the numbers stay comparable between them.
    uint128 public minPositionNotional = 10e6;
    uint128 public maxPositionNotional = 100_000e6;
    uint128 public maxTotalNotional = 1_000_000e6;

    /// @notice Totals across every maker. Kept alongside the per-maker books so
    /// the solvency invariant can be checked without iterating the set.
    uint256 public makerUsdcFree;
    uint256 public makerUsdcReserved;
    uint256 public makerBtcFree;
    uint256 public makerBtcReserved;

    /// @notice USDC locked as collateral across open puts.
    uint256 public writerUsdcCollateral;
    /// @notice Underlying locked as collateral across open covered calls.
    uint256 public writerBtcCollateral;

    /// @notice Cash notional across all open positions, for the protocol cap.
    uint256 public totalOpenNotional;

    uint256 public nextPositionId = 1;
    mapping(uint256 => Position) private _positions;
    mapping(address => uint256[]) private _writerPositionIds;
    /// @dev Scoped per maker, so one maker can never burn another's quote nonce.
    mapping(address => mapping(uint256 => bool)) public usedNonces;

    /// @notice When each position was written, unix seconds. Kept outside
    /// `Position` so its ABI stays the same as the previous deployment's.
    mapping(uint256 => uint64) public openedAt;
    /// @notice The terms of each closed position's close.
    mapping(uint256 => CloseRecord) public closes;
    mapping(address => CloseTerms) private _closeTerms;

    // ---------------------------------------------------------------- events

    event MakerRegistered(address indexed maker, address indexed signer);
    event MakerSignerUpdated(address indexed maker, address indexed signer);
    event MakerActiveUpdated(address indexed maker, bool active);
    event MakerPremiumCapUpdated(address indexed maker, uint128 maxPremiumPerBtc);
    event MakerDeposited(address indexed maker, bool isUsdc, uint256 amount);
    event MakerWithdrawn(address indexed maker, address indexed to, bool isUsdc, uint256 amount);
    event OptionWritten(
        uint256 indexed id,
        address indexed writer,
        address indexed maker,
        bool isPut,
        uint64 strike,
        uint64 qty,
        uint64 expiry,
        uint128 collateral,
        uint128 premium
    );
    event OptionSettled(
        uint256 indexed id,
        address indexed writer,
        uint64 settlementPrice,
        bool assigned,
        uint128 intrinsicUsdc,
        bool viaFallback
    );
    event OptionClosed(
        uint256 indexed id,
        address indexed writer,
        address indexed maker,
        bool paidInBtc,
        uint128 costUsdc,
        uint64 costBtc,
        uint64 btcPrice
    );
    event MakerCloseTermsUpdated(
        address indexed maker,
        bool enabled,
        uint64 shortTenor,
        uint64 minDelay,
        uint64 cutoff,
        uint64 shortMinDelay,
        uint64 shortCutoff
    );
    event OracleProposed(address indexed oracle, uint64 readyAt);
    event OracleProposalCancelled(address indexed oracle);
    event OracleUpdated(address indexed oracle);
    event RiskParamsUpdated(
        uint64 minTenor,
        uint64 maxTenor,
        uint64 fallbackDelay,
        uint128 minPositionNotional,
        uint128 maxPositionNotional,
        uint128 maxTotalNotional
    );

    // ---------------------------------------------------------------- errors

    error ZeroAddress();
    error NotQuoteWriter();
    error QuoteExpired();
    error NonceAlreadyUsed();
    error InvalidOptionParams();
    error ExpiryOutOfRange();
    error InvalidQuoteSignature();
    error MakerNotActive();
    error MakerAlreadyRegistered();
    error NotMaker();
    error InvalidPremium();
    error PremiumAboveMakerCap();
    error PositionTooSmall();
    error PositionTooLarge();
    error ProtocolCapReached();
    error InsufficientMakerLiquidity();
    error InsufficientMakerInventory();
    error PositionNotOpen();
    error NotYetExpired();
    error FallbackTooEarly();
    error InvalidRiskParams();
    error UnsupportedToken();
    error NoPendingOracle();
    error OracleNotReady();
    error CloseNotOffered();
    error CloseNotYetOpen();
    error CloseWindowEnded();
    error CloseMakerMismatch();
    error InvalidCloseCost();
    error InvalidCloseTerms();

    // ---------------------------------------------------------------- setup

    constructor(address usdc_, address btc_, address oracle_)
        EIP712("WritOptions", "3")
        Ownable(msg.sender)
    {
        if (usdc_ == address(0) || btc_ == address(0) || oracle_ == address(0)) {
            revert ZeroAddress();
        }
        // Every amount in this contract assumes 6-decimal cash and an 8-decimal
        // underlying. An 18-decimal token would misprice by 1e10 silently, so
        // refuse it at deployment instead.
        if (IERC20Metadata(usdc_).decimals() != 6 || IERC20Metadata(btc_).decimals() != 8) {
            revert UnsupportedToken();
        }
        usdc = IERC20(usdc_);
        btc = IERC20(btc_);
        oracle = IOracleAdapter(oracle_);
    }

    // ---------------------------------------------------------------- write

    /// @notice Execute a maker's signed quote: lock collateral, receive the premium instantly.
    /// @param q The quote exactly as the maker's signer signed it.
    /// @param signature EIP-712 signature over `q` by `makers[q.maker].signer`.
    function writeOption(Quote calldata q, bytes calldata signature)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 id)
    {
        if (q.writer != msg.sender) revert NotQuoteWriter();
        if (block.timestamp > q.quoteDeadline) revert QuoteExpired();
        if (usedNonces[q.maker][q.nonce]) revert NonceAlreadyUsed();
        if (q.qty == 0 || q.strike == 0) revert InvalidOptionParams();
        if (q.expiry < block.timestamp + minTenor || q.expiry > block.timestamp + maxTenor) {
            revert ExpiryOutOfRange();
        }
        MakerAccount storage m = makers[q.maker];
        if (!m.active) revert MakerNotActive();
        // Each maker signs for its own book, so one maker's signer can never
        // commit another's inventory.
        if (ECDSA.recover(hashQuote(q), signature) != m.signer) revert InvalidQuoteSignature();

        uint128 notional = OptionMath.notionalUsdc(q.strike, q.qty);
        if (q.premium == 0 || q.premium >= notional) revert InvalidPremium();
        // premium / (qty / 1e8) > cap, without dividing.
        if (
            m.maxPremiumPerBtc != 0
                && uint256(q.premium) * 1e8 > uint256(m.maxPremiumPerBtc) * q.qty
        ) revert PremiumAboveMakerCap();
        if (notional < minPositionNotional) revert PositionTooSmall();
        if (notional > maxPositionNotional) revert PositionTooLarge();
        if (totalOpenNotional + notional > maxTotalNotional) revert ProtocolCapReached();
        if (m.usdcFree < q.premium) revert InsufficientMakerLiquidity();

        usedNonces[q.maker][q.nonce] = true;
        m.usdcFree -= q.premium;
        makerUsdcFree -= q.premium;
        totalOpenNotional += notional;

        uint128 collateral = _openLegs(q, notional);

        id = nextPositionId++;
        _positions[id] = Position({
            writer: msg.sender,
            maker: q.maker,
            isPut: q.isPut,
            strike: q.strike,
            qty: q.qty,
            expiry: q.expiry,
            collateral: collateral,
            premium: q.premium,
            settlementPrice: 0,
            assigned: false,
            state: PositionState.Open
        });
        _writerPositionIds[msg.sender].push(id);
        openedAt[id] = uint64(block.timestamp);

        usdc.safeTransfer(msg.sender, q.premium);

        emit OptionWritten(
            id, msg.sender, q.maker, q.isPut, q.strike, q.qty, q.expiry, collateral, q.premium
        );
    }

    /// @dev Pull the writer's collateral in and reserve the side the maker may owe.
    /// Split out of `writeOption` to keep the stack flat.
    function _openLegs(Quote calldata q, uint128 notional) internal returns (uint128 collateral) {
        MakerAccount storage m = makers[q.maker];
        if (q.isPut) {
            // Writer posts cash; the maker may have to deliver the underlying.
            collateral = notional;
            if (m.btcFree < q.qty) revert InsufficientMakerInventory();
            m.btcFree -= q.qty;
            m.btcReserved += q.qty;
            makerBtcFree -= q.qty;
            makerBtcReserved += q.qty;
            writerUsdcCollateral += collateral;
            usdc.safeTransferFrom(msg.sender, address(this), collateral);
        } else {
            // Writer posts the underlying; the maker may have to pay the strike.
            collateral = q.qty;
            if (m.usdcFree < notional) revert InsufficientMakerLiquidity();
            m.usdcFree -= notional;
            m.usdcReserved += notional;
            makerUsdcFree -= notional;
            makerUsdcReserved += notional;
            writerBtcCollateral += collateral;
            btc.safeTransferFrom(msg.sender, address(this), collateral);
        }
    }

    // ---------------------------------------------------------------- settle

    /// @notice Settle an expired position against the oracle price at expiry.
    /// @dev Anyone may call. `msg.value` covers the oracle update fee.
    /// @param oracleData Oracle-specific payload (for Pyth: abi.encode(bytes[] hermesUpdates)).
    function settle(uint256 id, bytes calldata oracleData) external payable nonReentrant {
        Position storage pos = _positions[id];
        if (pos.state != PositionState.Open) revert PositionNotOpen();
        if (block.timestamp < pos.expiry) revert NotYetExpired();

        uint64 price = oracle.getSettlementPrice{value: msg.value}(pos.expiry, oracleData);
        _settle(pos, id, price, false);
    }

    /// @notice Settle many positions sharing one expiry against a single oracle
    /// update, so a whole expiry costs one fee instead of one fee per position.
    function settleMany(uint256[] calldata ids, bytes calldata oracleData)
        external
        payable
        nonReentrant
    {
        if (ids.length == 0) revert InvalidOptionParams();
        uint64 expiry = _positions[ids[0]].expiry;

        uint64 price = oracle.getSettlementPrice{value: msg.value}(expiry, oracleData);
        for (uint256 i; i < ids.length; ++i) {
            Position storage pos = _positions[ids[i]];
            // One oracle read is only valid for the expiry it was fetched at.
            if (pos.state != PositionState.Open || pos.expiry != expiry) revert PositionNotOpen();
            if (block.timestamp < pos.expiry) revert NotYetExpired();
            _settle(pos, ids[i], price, false);
        }
    }

    /// @notice Escape hatch: owner settles with a manual price if the oracle
    /// could not produce one, only after `fallbackDelay` past expiry.
    function settleFallback(uint256 id, uint64 price1e8) external onlyOwner nonReentrant {
        Position storage pos = _positions[id];
        if (pos.state != PositionState.Open) revert PositionNotOpen();
        if (block.timestamp < uint256(pos.expiry) + fallbackDelay) revert FallbackTooEarly();
        if (price1e8 == 0) revert InvalidOptionParams();

        _settle(pos, id, price1e8, true);
    }

    /// @dev Four branches. Out of the money, every leg goes back where it came
    /// from. Assigned, the two sides swap in full at the strike — never a part
    /// of the collateral, which is what makes this delivery rather than a
    /// difference payment.
    function _settle(Position storage pos, uint256 id, uint64 price, bool viaFallback) internal {
        bool assigned = OptionMath.isAssigned(pos.isPut, pos.strike, price);
        uint128 notional = OptionMath.notionalUsdc(pos.strike, pos.qty);
        uint128 intrinsic = OptionMath.intrinsicUsdc(pos.isPut, pos.strike, pos.qty, price);

        pos.state = PositionState.Settled;
        pos.settlementPrice = price;
        pos.assigned = assigned;
        totalOpenNotional -= notional;

        MakerAccount storage m = makers[pos.maker];

        if (pos.isPut) {
            writerUsdcCollateral -= pos.collateral;
            m.btcReserved -= pos.qty;
            makerBtcReserved -= pos.qty;
            if (assigned) {
                // Writer buys at the strike: their cash goes to the maker, the
                // underlying goes to them.
                m.usdcFree += pos.collateral;
                makerUsdcFree += pos.collateral;
                btc.safeTransfer(pos.writer, pos.qty);
            } else {
                m.btcFree += pos.qty;
                makerBtcFree += pos.qty;
                usdc.safeTransfer(pos.writer, pos.collateral);
            }
        } else {
            writerBtcCollateral -= pos.collateral;
            m.usdcReserved -= notional;
            makerUsdcReserved -= notional;
            if (assigned) {
                // Writer sells at the strike: their underlying goes to the maker,
                // the cash comes to them.
                m.btcFree += pos.collateral;
                makerBtcFree += pos.collateral;
                usdc.safeTransfer(pos.writer, notional);
            } else {
                m.usdcFree += notional;
                makerUsdcFree += notional;
                btc.safeTransfer(pos.writer, pos.collateral);
            }
        }

        emit OptionSettled(id, pos.writer, price, assigned, intrinsic, viaFallback);
    }

    // ---------------------------------------------------------------- close

    /// @notice Buy an open position back before expiry at its maker's signed
    /// price. In one transaction the maker is paid, neither side owes delivery
    /// any more, the maker's reserve is freed and the collateral returns.
    /// @param q The close quote exactly as the maker's signer signed it.
    /// @param signature EIP-712 signature over `q` by `makers[pos.maker].signer`.
    function closeEarly(CloseQuote calldata q, bytes calldata signature)
        external
        nonReentrant
        whenNotPaused
    {
        Position storage pos = _positions[q.positionId];
        if (pos.state != PositionState.Open) revert PositionNotOpen();
        if (q.writer != msg.sender || pos.writer != msg.sender) revert NotQuoteWriter();
        if (q.maker != pos.maker) revert CloseMakerMismatch();
        if (block.timestamp > q.quoteDeadline) revert QuoteExpired();
        if (usedNonces[q.maker][q.nonce]) revert NonceAlreadyUsed();

        MakerAccount storage m = makers[pos.maker];
        // The owner's lever on a maker stops its closes as well as its writes.
        if (!m.active) revert MakerNotActive();
        if (!_closeTerms[pos.maker].enabled) revert CloseNotOffered();
        (uint64 opensAt, uint64 endsAt) = _closeWindow(q.positionId, pos);
        if (block.timestamp < opensAt) revert CloseNotYetOpen();
        if (block.timestamp >= endsAt) revert CloseWindowEnded();
        if (ECDSA.recover(hashCloseQuote(q), signature) != m.signer) revert InvalidQuoteSignature();
        _checkCloseCost(q, pos);

        usedNonces[q.maker][q.nonce] = true;
        pos.state = PositionState.Closed;
        totalOpenNotional -= OptionMath.notionalUsdc(pos.strike, pos.qty);
        closes[q.positionId] = CloseRecord({
            closedAt: uint64(block.timestamp),
            paidInBtc: q.payInBtc,
            costUsdc: q.costUsdc,
            costBtc: q.costBtc,
            btcPrice: q.btcPrice
        });

        if (pos.isPut) _closePut(pos, m, q.costUsdc);
        else _closeCall(pos, m, q);

        emit OptionClosed(
            q.positionId, pos.writer, pos.maker, q.payInBtc, q.costUsdc, q.costBtc, q.btcPrice
        );
    }

    /// @dev A put pays out of its own cash: the maker's BTC reserve is freed, the
    /// price joins the maker's free USDC, the rest of the collateral goes back.
    function _closePut(Position storage pos, MakerAccount storage m, uint128 cost) internal {
        writerUsdcCollateral -= pos.collateral;
        m.btcReserved -= pos.qty;
        makerBtcReserved -= pos.qty;
        m.btcFree += pos.qty;
        makerBtcFree += pos.qty;
        m.usdcFree += cost;
        makerUsdcFree += cost;
        usdc.safeTransfer(pos.writer, pos.collateral - cost);
    }

    /// @dev A call frees the maker's USDC reserve and returns the BTC: all of it
    /// when the price comes from the wallet in USDC, less the BTC price otherwise.
    function _closeCall(Position storage pos, MakerAccount storage m, CloseQuote calldata q)
        internal
    {
        uint128 notional = OptionMath.notionalUsdc(pos.strike, pos.qty);
        writerBtcCollateral -= pos.collateral;
        m.usdcReserved -= notional;
        makerUsdcReserved -= notional;
        m.usdcFree += notional;
        makerUsdcFree += notional;
        if (q.payInBtc) {
            m.btcFree += q.costBtc;
            makerBtcFree += q.costBtc;
            btc.safeTransfer(pos.writer, pos.collateral - q.costBtc);
        } else {
            m.usdcFree += q.costUsdc;
            makerUsdcFree += q.costUsdc;
            usdc.safeTransferFrom(pos.writer, address(this), q.costUsdc);
            btc.safeTransfer(pos.writer, pos.collateral);
        }
    }

    /// @dev A put pays in USDC below its collateral. A call pays in USDC, or in
    /// BTC below its collateral, converted from the USDC price at the quoted
    /// rate and rounded up, so the two amounts kept always agree.
    function _checkCloseCost(CloseQuote calldata q, Position storage pos) internal view {
        if (q.costUsdc == 0) revert InvalidCloseCost();
        if (!q.payInBtc) {
            if (q.costBtc != 0 || q.btcPrice != 0) revert InvalidCloseCost();
            if (pos.isPut && q.costUsdc >= pos.collateral) revert InvalidCloseCost();
            return;
        }
        if (pos.isPut || q.btcPrice == 0) revert InvalidCloseCost();
        uint256 btcDue = (uint256(q.costUsdc) * 1e10 + q.btcPrice - 1) / q.btcPrice;
        if (q.costBtc != btcDue || q.costBtc >= pos.collateral) revert InvalidCloseCost();
    }

    function _closeWindow(uint256 id, Position storage pos)
        internal
        view
        returns (uint64 opensAt, uint64 endsAt)
    {
        CloseTerms storage t = _closeTerms[pos.maker];
        uint64 written = openedAt[id];
        CloseWindow storage w =
            t.shortTenor != 0 && pos.expiry - written < t.shortTenor ? t.short_ : t.normal;
        opensAt = written + w.minDelay;
        endsAt = pos.expiry - w.cutoff;
    }

    /// @notice Offer closes on your positions, or stop, and set when they may
    /// happen. Applies to every open position of yours, already written or not.
    /// @param shortTenor Positions written with less than this to expiry use the
    /// short window; 0 puts every position on the normal one.
    function setCloseTerms(
        bool enabled,
        uint64 shortTenor,
        uint64 minDelay,
        uint64 cutoff,
        uint64 shortMinDelay,
        uint64 shortCutoff
    ) external {
        if (makers[msg.sender].signer == address(0)) revert NotMaker();
        if (
            shortTenor > MAX_CLOSE_PERIOD || minDelay > MAX_CLOSE_PERIOD || cutoff > MAX_CLOSE_PERIOD
                || shortMinDelay > MAX_CLOSE_PERIOD || shortCutoff > MAX_CLOSE_PERIOD
        ) revert InvalidCloseTerms();
        // A close never runs into the fixing: some cutoff is always kept.
        if (enabled && (cutoff == 0 || (shortTenor != 0 && shortCutoff == 0))) revert InvalidCloseTerms();
        _closeTerms[msg.sender] = CloseTerms({
            enabled: enabled,
            shortTenor: shortTenor,
            normal: CloseWindow(minDelay, cutoff),
            short_: CloseWindow(shortMinDelay, shortCutoff)
        });
        emit MakerCloseTermsUpdated(
            msg.sender, enabled, shortTenor, minDelay, cutoff, shortMinDelay, shortCutoff
        );
    }

    // --------------------------------------------------------------- makers

    /// @notice Allowlist a counterparty and the key that signs its quotes.
    function registerMaker(address maker, address signer) external onlyOwner {
        if (maker == address(0) || signer == address(0)) revert ZeroAddress();
        if (makers[maker].signer != address(0)) revert MakerAlreadyRegistered();
        makers[maker].signer = signer;
        makers[maker].active = true;
        emit MakerRegistered(maker, signer);
        emit MakerActiveUpdated(maker, true);
    }

    /// @notice Rotate your own signing key. Only the maker can: whoever controls
    /// the signer controls what the maker's balance pays out, so not even the
    /// owner may point it elsewhere. The owner's lever is `setMakerActive`.
    function setMakerSigner(address signer) external {
        if (makers[msg.sender].signer == address(0)) revert NotMaker();
        if (signer == address(0)) revert ZeroAddress();
        makers[msg.sender].signer = signer;
        emit MakerSignerUpdated(msg.sender, signer);
    }

    /// @notice Cap the premium your quotes may pay, in USDC per 1 BTC of size.
    /// @dev Defence in depth for a hot signing key: whatever a leaked signer
    /// signs, no single write can take more than this per BTC. 0 removes it.
    function setMakerPremiumCap(uint128 maxPremiumPerBtc) external {
        if (makers[msg.sender].signer == address(0)) revert NotMaker();
        makers[msg.sender].maxPremiumPerBtc = maxPremiumPerBtc;
        emit MakerPremiumCapUpdated(msg.sender, maxPremiumPerBtc);
    }

    /// @notice Stop or resume a maker quoting. Open positions are unaffected:
    /// their inventory is already reserved and still settles normally.
    function setMakerActive(address maker, bool active) external onlyOwner {
        if (makers[maker].signer == address(0)) revert MakerNotActive();
        makers[maker].active = active;
        emit MakerActiveUpdated(maker, active);
    }

    /// @notice Fund your own book. Makers hold their own balances here.
    function depositMakerUsdc(uint256 amount) external {
        MakerAccount storage m = makers[msg.sender];
        if (m.signer == address(0)) revert NotMaker();
        // Checked: an amount past uint128 would split the book from the totals.
        m.usdcFree += SafeCast.toUint128(amount);
        makerUsdcFree += amount;
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        emit MakerDeposited(msg.sender, true, amount);
    }

    function depositMakerBtc(uint256 amount) external {
        MakerAccount storage m = makers[msg.sender];
        if (m.signer == address(0)) revert NotMaker();
        m.btcFree += SafeCast.toUint128(amount);
        makerBtcFree += amount;
        btc.safeTransferFrom(msg.sender, address(this), amount);
        emit MakerDeposited(msg.sender, false, amount);
    }

    /// @notice Withdraw your uncommitted balance. Reserves belong to open
    /// positions and are unreachable until those settle.
    function withdrawMakerUsdc(address to, uint256 amount) external {
        MakerAccount storage m = makers[msg.sender];
        if (m.signer == address(0)) revert NotMaker();
        if (to == address(0)) revert ZeroAddress();
        if (amount > m.usdcFree) revert InsufficientMakerLiquidity();
        m.usdcFree -= uint128(amount);
        makerUsdcFree -= amount;
        usdc.safeTransfer(to, amount);
        emit MakerWithdrawn(msg.sender, to, true, amount);
    }

    function withdrawMakerBtc(address to, uint256 amount) external {
        MakerAccount storage m = makers[msg.sender];
        if (m.signer == address(0)) revert NotMaker();
        if (to == address(0)) revert ZeroAddress();
        if (amount > m.btcFree) revert InsufficientMakerInventory();
        m.btcFree -= uint128(amount);
        makerBtcFree -= amount;
        btc.safeTransfer(to, amount);
        emit MakerWithdrawn(msg.sender, to, false, amount);
    }

    // ---------------------------------------------------------------- admin

    /// @notice Announce a new oracle. It can take over after ORACLE_DELAY, which
    /// gives everyone with an open position a day to see the change coming.
    function proposeOracle(address oracle_) external onlyOwner {
        if (oracle_ == address(0)) revert ZeroAddress();
        pendingOracle = IOracleAdapter(oracle_);
        pendingOracleReadyAt = uint64(block.timestamp) + ORACLE_DELAY;
        emit OracleProposed(oracle_, pendingOracleReadyAt);
    }

    function acceptOracle() external onlyOwner {
        address next = address(pendingOracle);
        if (next == address(0)) revert NoPendingOracle();
        if (block.timestamp < pendingOracleReadyAt) revert OracleNotReady();
        oracle = pendingOracle;
        delete pendingOracle;
        delete pendingOracleReadyAt;
        emit OracleUpdated(next);
    }

    function cancelOracle() external onlyOwner {
        address next = address(pendingOracle);
        if (next == address(0)) revert NoPendingOracle();
        delete pendingOracle;
        delete pendingOracleReadyAt;
        emit OracleProposalCancelled(next);
    }

    function setRiskParams(
        uint64 minTenor_,
        uint64 maxTenor_,
        uint64 fallbackDelay_,
        uint128 minPositionNotional_,
        uint128 maxPositionNotional_,
        uint128 maxTotalNotional_
    ) external onlyOwner {
        if (
            minTenor_ == 0 || minTenor_ >= maxTenor_ || fallbackDelay_ < MIN_FALLBACK_DELAY
                || minPositionNotional_ == 0 || minPositionNotional_ > maxPositionNotional_
                || maxPositionNotional_ > maxTotalNotional_
        ) revert InvalidRiskParams();
        minTenor = minTenor_;
        maxTenor = maxTenor_;
        fallbackDelay = fallbackDelay_;
        minPositionNotional = minPositionNotional_;
        maxPositionNotional = maxPositionNotional_;
        maxTotalNotional = maxTotalNotional_;
        emit RiskParamsUpdated(
            minTenor_,
            maxTenor_,
            fallbackDelay_,
            minPositionNotional_,
            maxPositionNotional_,
            maxTotalNotional_
        );
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // ---------------------------------------------------------------- views

    /// @notice EIP-712 digest of a quote; sign this off-chain, verify anywhere.
    function hashQuote(Quote calldata q) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    QUOTE_TYPEHASH,
                    q.writer,
                    q.maker,
                    q.isPut,
                    q.strike,
                    q.qty,
                    q.expiry,
                    q.premium,
                    q.quoteDeadline,
                    q.nonce
                )
            )
        );
    }

    /// @notice EIP-712 digest of a close quote; sign this off-chain, verify anywhere.
    function hashCloseQuote(CloseQuote calldata q) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    CLOSE_QUOTE_TYPEHASH,
                    q.positionId,
                    q.writer,
                    q.maker,
                    q.payInBtc,
                    q.costUsdc,
                    q.costBtc,
                    q.btcPrice,
                    q.quoteDeadline,
                    q.nonce
                )
            )
        );
    }

    /// @notice A maker's close terms.
    function closeTerms(address maker) external view returns (CloseTerms memory) {
        return _closeTerms[maker];
    }

    /// @notice When a position may close: from `opensAt` until just before
    /// `endsAt`. `enabled` is false when it is not open, its maker does not
    /// quote closes, or its window is empty (a tenor shorter than the delay and
    /// the cutoff together); the times are still given in that last case.
    /// Pause is separate: `paused()`.
    function closeWindow(uint256 id)
        external
        view
        returns (bool enabled, uint64 opensAt, uint64 endsAt)
    {
        Position storage pos = _positions[id];
        if (pos.state != PositionState.Open) return (false, 0, 0);
        (opensAt, endsAt) = _closeWindow(id, pos);
        enabled = _closeTerms[pos.maker].enabled && makers[pos.maker].active && opensAt < endsAt;
    }

    function getPosition(uint256 id) external view returns (Position memory) {
        return _positions[id];
    }

    function getWriterPositionIds(address writer) external view returns (uint256[] memory) {
        return _writerPositionIds[writer];
    }

    /// @notice Collateral a writer must lock: USDC (1e6) for a put, underlying
    /// (1e8) for a covered call.
    function collateralRequired(bool isPut, uint64 strike, uint64 qty)
        external
        pure
        returns (uint128)
    {
        return isPut ? OptionMath.notionalUsdc(strike, qty) : qty;
    }

    /// @notice Positions `fromId` .. `fromId + count - 1` that exist, in order.
    /// @dev Lets a keeper or a UI read a page of the book in one call.
    function getPositions(uint256 fromId, uint256 count)
        external
        view
        returns (Position[] memory page)
    {
        if (fromId == 0) fromId = 1;
        uint256 end = fromId + count;
        if (end > nextPositionId) end = nextPositionId;
        if (fromId >= end) return new Position[](0);
        page = new Position[](end - fromId);
        for (uint256 i; i < page.length; ++i) {
            page[i] = _positions[fromId + i];
        }
    }
}
