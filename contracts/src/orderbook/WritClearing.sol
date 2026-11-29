// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

import {IOracleAdapter} from "../interfaces/IOracleAdapter.sol";
import {WritTestUSDC} from "./WritTestUSDC.sol";

/// @title WritClearing
/// @notice Accounts, sessions, fills, net positions, collateral and settlement
/// for the isolated BTC options orderbook prototype on GIWA Sepolia.
///
/// Units. One lot is 0.01 BTC. Prices are whole USDC per BTC (tick 1). The
/// premium of one lot at price p is p * 0.01 USDC, i.e. p * 1e4 in 6-decimal
/// units. Collateral per short lot: put K * 1e4, call 2 * K * 1e4.
///
/// The order reserve lives off-chain in the matcher. On-chain, every fill leg
/// ends with `balance >= locked` for both sides, so a race with a withdrawal is
/// decided here. Only `filler` submits fills; the fill price is the maker's
/// limit. Settlement takes the unique first tick at or after the anchor from the
/// series' adapter; see the design note for the normal/fallback/cancel paths.
contract WritClearing is EIP712 {
    // ---------------------------------------------------------------- constants

    uint256 public constant GIWA_SEPOLIA_CHAIN_ID = 91342;
    /// @dev 6-decimal USDC per (price unit x one 0.01 BTC lot).
    uint256 public constant UNIT = 1e4;
    uint8 public constant CALL_MULTIPLIER = 2;
    uint64 public constant CUTOFF_BEFORE = 60;
    uint64 public constant FALLBACK_AFTER = 300;
    uint64 public constant DEADLINE_AFTER = 7 days;
    uint256 public constant MAX_LEGS = 10;
    uint256 public constant MAX_SESSIONS = 5;
    uint64 public constant MAX_SESSION_TTL = 7 days;
    uint64 public constant MAX_SIG_DEADLINE = 1 hours;

    uint8 public constant GTC = 0;
    uint8 public constant POST_ONLY = 1;
    uint8 public constant IOC = 2;
    uint8 public constant FOK = 3;

    uint8 public constant OPEN = 0;
    uint8 public constant FINALIZED = 1;
    uint8 public constant CANCELLED = 2;

    uint8 public constant KIND_NORMAL = 0;
    uint8 public constant KIND_FALLBACK = 1;
    uint8 public constant KIND_CANCELLED = 2;

    bytes32 public constant ORDER_TYPEHASH = keccak256(
        "Order(address account,address signer,uint256 seriesId,bool isBuy,uint64 lots,uint64 limitPrice,uint8 tif,bool reduceOnly,uint256 nonce,uint64 epoch,uint64 expiry)"
    );
    bytes32 public constant SESSION_GRANT_TYPEHASH = keccak256(
        "SessionGrant(address account,address sessionKey,uint64 sessionExpiry,bool claimFaucet,uint64 deadline,uint256 nonce)"
    );
    bytes32 public constant ACCOUNT_REVOKE_TYPEHASH =
        keccak256("AccountRevoke(address account,address sessionKey,bool bumpEpoch,uint64 deadline,uint256 nonce)");

    // -------------------------------------------------------------------- types

    struct Order {
        address account;
        address signer;
        uint256 seriesId;
        bool isBuy;
        uint64 lots;
        uint64 limitPrice;
        uint8 tif;
        bool reduceOnly;
        uint256 nonce;
        uint64 epoch;
        uint64 expiry;
    }

    struct Leg {
        Order maker;
        bytes sig;
        uint64 lots;
    }

    struct SessionGrant {
        address account;
        address sessionKey;
        uint64 sessionExpiry;
        bool claimFaucet;
        uint64 deadline;
        uint256 nonce;
    }

    struct AccountRevoke {
        address account;
        address sessionKey;
        bool bumpEpoch;
        uint64 deadline;
        uint256 nonce;
    }

    struct Series {
        uint64 expiry;
        uint64 strike;
        bool isCall;
        uint8 state;
        bool hasFallback;
        uint64 price1e8;
        uint64 fallbackPrice1e8;
        IOracleAdapter adapter;
        uint128 collateralPerLot;
        uint128 payoffPerLot;
        uint128 openInterest;
        uint128 deficit;
        uint128 vaultDraw;
        uint128 minted;
    }

    struct Session {
        uint64 expiry;
        bool revoked;
    }

    struct OrderState {
        bytes32 hash;
        uint64 filled;
        bool closed;
    }

    // -------------------------------------------------------------------- state

    WritTestUSDC public immutable token;
    IOracleAdapter public immutable adapter;
    address public immutable owner;
    address public immutable filler;

    Series[] internal _series;
    uint256 public vaultBalance;

    mapping(address => uint256) public balance;
    mapping(address => uint256) public locked;
    mapping(address => uint64) public epoch;
    mapping(address => mapping(address => Session)) public sessions;
    mapping(address => address[]) internal _sessionKeys;
    mapping(uint256 => mapping(address => int256)) public position;
    mapping(uint256 => mapping(address => bool)) public accountSettled;
    mapping(address => mapping(uint256 => OrderState)) public orderState;
    mapping(address => mapping(uint256 => bool)) public actionNonceUsed;

    // ------------------------------------------------------------------- events

    event SeriesListed(uint256 indexed seriesId, uint64 expiry, uint64 strike, bool isCall, uint128 collateralPerLot);
    event Deposited(address indexed account, uint256 amount);
    event Withdrawn(address indexed account, uint256 amount);
    event FaucetCredited(address indexed account, uint256 amount);
    event VaultFunded(uint256 amount);
    event SessionAuthorized(address indexed account, address indexed key, uint64 expiry);
    event SessionRevoked(address indexed account, address indexed key);
    event EpochBumped(address indexed account, uint64 epoch);
    event OrderClosed(address indexed account, uint256 indexed nonce);
    event Trade(
        uint256 indexed seriesId,
        address indexed maker,
        address indexed taker,
        uint256 makerNonce,
        uint256 takerNonce,
        bool takerIsBuy,
        uint64 lots,
        uint64 price
    );
    event FallbackRecorded(uint256 indexed seriesId, uint64 price1e8);
    event SeriesFinalized(
        uint256 indexed seriesId, uint8 kind, uint64 price1e8, uint128 deficit, uint128 vaultDraw, uint128 minted
    );
    event AccountSettled(uint256 indexed seriesId, address indexed account, int256 delta);

    // ------------------------------------------------------------------- errors

    error WrongChain();
    error NotOwner();
    error NotFiller();
    error ZeroAmount();
    error BadSeries();
    error SeriesNotOpen();
    error TradingClosed();
    error BadLegs();
    error BadSignature();
    error SignerNotAuthorized();
    error StaleEpoch();
    error OrderExpired();
    error RoleViolation();
    error PriceMismatch();
    error SelfMatch();
    error NonceBoundToOtherOrder();
    error OrderClosedErr();
    error Overfill();
    error ReduceOnlyExceeded();
    error FokIncomplete();
    error InsufficientBalance(address account);
    error InsufficientFree(address account);
    error BadSession();
    error SessionLimit();
    error KeyRevokedForever();
    error BadDeadline();
    error ActionNonceUsed();
    error OutsideWindow();
    error AlreadyRecorded();
    error NotSettleable();

    // -------------------------------------------------------------- constructor

    constructor(WritTestUSDC token_, IOracleAdapter adapter_, address owner_, address filler_)
        EIP712("Writ Orderbook", "1")
    {
        if (block.chainid != GIWA_SEPOLIA_CHAIN_ID) revert WrongChain();
        token = token_;
        adapter = adapter_;
        owner = owner_;
        filler = filler_;
    }

    // ------------------------------------------------------------------- series

    /// @notice List a series. Its terms (expiry, strike, type, multiplier,
    /// adapter) are fixed here and cannot be changed later.
    function listSeries(uint64 expiry, uint64 strike, bool isCall) external returns (uint256 id) {
        if (msg.sender != owner) revert NotOwner();
        if (strike == 0 || expiry <= block.timestamp + CUTOFF_BEFORE) revert BadSeries();
        uint128 coll = uint128(uint256(strike) * UNIT * (isCall ? CALL_MULTIPLIER : 1));
        id = _series.length;
        Series storage s = _series.push();
        s.expiry = expiry;
        s.strike = strike;
        s.isCall = isCall;
        s.adapter = adapter;
        s.collateralPerLot = coll;
        emit SeriesListed(id, expiry, strike, isCall, coll);
    }

    function seriesCount() external view returns (uint256) {
        return _series.length;
    }

    function getSeries(uint256 id) external view returns (Series memory) {
        return _series[id];
    }

    function sessionKeysOf(address account) external view returns (address[] memory) {
        return _sessionKeys[account];
    }

    // ----------------------------------------------------------- cash movements

    function deposit(uint256 amount) external {
        _pull(msg.sender, amount);
    }

    /// @notice Deposit with an EIP-2612 permit and, optionally, register a
    /// session key in the same transaction.
    function depositWithPermit(
        uint256 amount,
        uint256 permitDeadline,
        uint8 v,
        bytes32 r,
        bytes32 s,
        address sessionKey,
        uint64 sessionExpiry
    ) external {
        // A front-run permit already set the allowance; the pull below decides.
        try token.permit(msg.sender, address(this), amount, permitDeadline, v, r, s) {} catch {}
        _pull(msg.sender, amount);
        if (sessionKey != address(0)) _authorize(msg.sender, sessionKey, sessionExpiry);
    }

    function withdraw(uint256 amount) external {
        if (amount == 0) revert ZeroAmount();
        uint256 bal = balance[msg.sender];
        if (bal < locked[msg.sender] + amount) revert InsufficientFree(msg.sender);
        balance[msg.sender] = bal - amount;
        require(token.transfer(msg.sender, amount));
        emit Withdrawn(msg.sender, amount);
    }

    /// @notice Owner funds the test-deficit vault. There is no way to withdraw it.
    function fundVault(uint256 amount) external {
        if (msg.sender != owner) revert NotOwner();
        if (amount == 0) revert ZeroAmount();
        require(token.transferFrom(msg.sender, address(this), amount));
        vaultBalance += amount;
        emit VaultFunded(amount);
    }

    function _pull(address account, uint256 amount) private {
        if (amount == 0) revert ZeroAmount();
        require(token.transferFrom(account, address(this), amount));
        balance[account] += amount;
        emit Deposited(account, amount);
    }

    // ----------------------------------------------------------------- sessions

    function authorizeSession(address key, uint64 expiry) external {
        _authorize(msg.sender, key, expiry);
    }

    function revokeSession(address key) external {
        _revoke(msg.sender, key);
    }

    /// @notice Invalidate every order signed so far, by any key.
    function bumpEpoch() external {
        _bump(msg.sender);
    }

    /// @notice Close single orders on-chain, including nonces never filled.
    function cancelOrders(uint256[] calldata nonces) external {
        for (uint256 i; i < nonces.length; ++i) {
            orderState[msg.sender][nonces[i]].closed = true;
            emit OrderClosed(msg.sender, nonces[i]);
        }
    }

    /// @notice Sponsored session grant: anyone may submit; the account's own
    /// key must have signed it. Optionally credits the faucet amount straight
    /// into the account's clearing balance, against the shared faucet quota.
    function authorizeSessionBySig(SessionGrant calldata g, bytes calldata sig) external {
        _useAction(g.account, g.nonce, g.deadline, keccak256(abi.encode(SESSION_GRANT_TYPEHASH, g)), sig);
        if (g.claimFaucet) {
            uint256 amount = token.faucetFor(g.account);
            balance[g.account] += amount;
            emit FaucetCredited(g.account, amount);
        }
        _authorize(g.account, g.sessionKey, g.sessionExpiry);
    }

    /// @notice Sponsored emergency stop: revoke a key and/or bump the epoch.
    function revokeBySig(AccountRevoke calldata r, bytes calldata sig) external {
        _useAction(r.account, r.nonce, r.deadline, keccak256(abi.encode(ACCOUNT_REVOKE_TYPEHASH, r)), sig);
        if (r.sessionKey != address(0)) _revoke(r.account, r.sessionKey);
        if (r.bumpEpoch) _bump(r.account);
    }

    function _useAction(address account, uint256 nonce, uint64 deadline, bytes32 structHash, bytes calldata sig)
        private
    {
        if (deadline < block.timestamp || deadline > block.timestamp + MAX_SIG_DEADLINE) revert BadDeadline();
        if (actionNonceUsed[account][nonce]) revert ActionNonceUsed();
        actionNonceUsed[account][nonce] = true;
        (address rec, ECDSA.RecoverError err,) = ECDSA.tryRecover(_hashTypedDataV4(structHash), sig);
        if (err != ECDSA.RecoverError.NoError || rec != account) revert BadSignature();
    }

    function _authorize(address account, address key, uint64 expiry) private {
        if (key == address(0) || key == account) revert BadSession();
        if (expiry <= block.timestamp || expiry > block.timestamp + MAX_SESSION_TTL) revert BadSession();
        Session storage se = sessions[account][key];
        if (se.revoked) revert KeyRevokedForever();
        address[] storage keys = _sessionKeys[account];
        bool present;
        for (uint256 i = keys.length; i > 0; --i) {
            address k = keys[i - 1];
            if (k == key) {
                present = true;
            } else if (sessions[account][k].expiry <= block.timestamp) {
                keys[i - 1] = keys[keys.length - 1];
                keys.pop();
            }
        }
        if (!present) {
            if (keys.length >= MAX_SESSIONS) revert SessionLimit();
            keys.push(key);
        }
        se.expiry = expiry;
        emit SessionAuthorized(account, key, expiry);
    }

    function _revoke(address account, address key) private {
        Session storage se = sessions[account][key];
        se.revoked = true;
        se.expiry = 0;
        address[] storage keys = _sessionKeys[account];
        for (uint256 i; i < keys.length; ++i) {
            if (keys[i] == key) {
                keys[i] = keys[keys.length - 1];
                keys.pop();
                break;
            }
        }
        emit SessionRevoked(account, key);
    }

    function _bump(address account) private {
        uint64 e = ++epoch[account];
        emit EpochBumped(account, e);
    }

    // -------------------------------------------------------------------- fills

    /// @notice EIP-712 digest a key signs for `o`.
    function orderDigest(Order calldata o) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(ORDER_TYPEHASH, o)));
    }

    /// @notice Match one taker against up to ten makers atomically. Each leg
    /// fills at the maker's limit. Reduce-only IOC is clipped to the position
    /// it can still close; reduce-only FOK and FOK revert unless filled whole.
    function fill(Order calldata taker, bytes calldata takerSig, Leg[] calldata legs) external {
        if (msg.sender != filler) revert NotFiller();
        if (legs.length == 0 || legs.length > MAX_LEGS) revert BadLegs();
        Series storage s = _series[taker.seriesId];
        if (s.state != OPEN) revert SeriesNotOpen();
        if (block.timestamp >= s.expiry - CUTOFF_BEFORE) revert TradingClosed();
        if (taker.tif == POST_ONLY || taker.tif > FOK) revert RoleViolation();
        if (taker.reduceOnly && taker.tif != IOC && taker.tif != FOK) revert RoleViolation();
        bytes32 takerHash = _checkOrder(taker, takerSig);

        uint64 total;
        for (uint256 i; i < legs.length; ++i) {
            total += _leg(s, taker, legs[i]);
        }
        if (taker.tif == FOK && total != taker.lots) revert FokIncomplete();
        _consume(taker.account, taker.nonce, takerHash, taker.lots, total);
        if (taker.tif == IOC || taker.tif == FOK) orderState[taker.account][taker.nonce].closed = true;
    }

    function _leg(Series storage s, Order calldata taker, Leg calldata leg) private returns (uint64 lots) {
        Order calldata mk = leg.maker;
        if (mk.seriesId != taker.seriesId || mk.isBuy == taker.isBuy) revert BadLegs();
        if (mk.account == taker.account) revert SelfMatch();
        if ((mk.tif != GTC && mk.tif != POST_ONLY) || mk.reduceOnly) revert RoleViolation();
        if (taker.isBuy ? mk.limitPrice > taker.limitPrice : mk.limitPrice < taker.limitPrice) revert PriceMismatch();
        lots = leg.lots;
        if (lots == 0) revert ZeroAmount();
        if (taker.reduceOnly) {
            int256 pos = position[taker.seriesId][taker.account];
            uint256 closable = taker.isBuy ? (pos < 0 ? uint256(-pos) : 0) : (pos > 0 ? uint256(pos) : 0);
            if (lots > closable) {
                if (taker.tif == FOK) revert ReduceOnlyExceeded();
                lots = uint64(closable);
                if (lots == 0) return 0;
            }
        }
        _consume(mk.account, mk.nonce, _checkOrder(mk, leg.sig), mk.lots, lots);
        (address buyer, address seller) = taker.isBuy ? (taker.account, mk.account) : (mk.account, taker.account);
        _trade(s, taker.seriesId, buyer, seller, lots, mk.limitPrice);
        emit Trade(taker.seriesId, mk.account, taker.account, mk.nonce, taker.nonce, taker.isBuy, lots, mk.limitPrice);
    }

    function _checkOrder(Order calldata o, bytes calldata sig) private view returns (bytes32 h) {
        if (o.lots == 0 || o.limitPrice == 0) revert ZeroAmount();
        h = orderDigest(o);
        (address rec, ECDSA.RecoverError err,) = ECDSA.tryRecover(h, sig);
        if (err != ECDSA.RecoverError.NoError || rec != o.signer) revert BadSignature();
        if (o.signer != o.account) {
            Session memory se = sessions[o.account][o.signer];
            if (se.revoked || se.expiry <= block.timestamp) revert SignerNotAuthorized();
        }
        if (o.epoch != epoch[o.account]) revert StaleEpoch();
        if (o.expiry <= block.timestamp) revert OrderExpired();
    }

    function _consume(address account, uint256 nonce, bytes32 h, uint64 orderLots, uint64 lots) private {
        OrderState storage st = orderState[account][nonce];
        if (st.closed) revert OrderClosedErr();
        if (st.hash == bytes32(0)) st.hash = h;
        else if (st.hash != h) revert NonceBoundToOtherOrder();
        uint64 filled = st.filled + lots;
        if (filled > orderLots) revert Overfill();
        st.filled = filled;
    }

    function _trade(Series storage s, uint256 id, address buyer, address seller, uint64 lots, uint64 price) private {
        uint256 premium = uint256(lots) * price * UNIT;
        uint256 coll = s.collateralPerLot;
        int256 pb = position[id][buyer];
        int256 ps = position[id][seller];
        int256 nb = pb + int256(uint256(lots));
        int256 ns = ps - int256(uint256(lots));
        position[id][buyer] = nb;
        position[id][seller] = ns;

        if (balance[buyer] < premium) revert InsufficientBalance(buyer);
        balance[buyer] -= premium;
        balance[seller] += premium;
        locked[buyer] = locked[buyer] - _shortLots(pb) * coll + _shortLots(nb) * coll;
        locked[seller] = locked[seller] - _shortLots(ps) * coll + _shortLots(ns) * coll;
        s.openInterest = uint128(
            s.openInterest + _longLots(nb) + _longLots(ns) - _longLots(pb) - _longLots(ps)
        );

        if (balance[buyer] < locked[buyer]) revert InsufficientBalance(buyer);
        if (balance[seller] < locked[seller]) revert InsufficientBalance(seller);
    }

    function _shortLots(int256 pos) private pure returns (uint256) {
        return pos < 0 ? uint256(-pos) : 0;
    }

    function _longLots(int256 pos) private pure returns (uint256) {
        return pos > 0 ? uint256(pos) : 0;
    }

    // --------------------------------------------------------------- settlement

    /// @notice Record the normal price: the first tick in [T, T + window].
    /// Accepted from T until the deadline D; finalizes the series at once.
    function recordNormal(uint256 id, bytes calldata data) external {
        Series storage s = _series[id];
        if (s.state != OPEN) revert SeriesNotOpen();
        if (block.timestamp < s.expiry || block.timestamp >= s.expiry + DEADLINE_AFTER) revert OutsideWindow();
        uint64 p = s.adapter.getSettlementPrice(s.expiry, data);
        _finalize(id, s, p, KIND_NORMAL);
    }

    /// @notice Record the fallback price at F = T + 5 min. Only stored; it is
    /// used at D if no normal price arrived by then.
    function recordFallback(uint256 id, bytes calldata data) external {
        Series storage s = _series[id];
        if (s.state != OPEN) revert SeriesNotOpen();
        if (s.hasFallback) revert AlreadyRecorded();
        uint64 f = s.expiry + FALLBACK_AFTER;
        if (block.timestamp < f || block.timestamp >= s.expiry + DEADLINE_AFTER) revert OutsideWindow();
        uint64 p = s.adapter.getSettlementPrice(f, data);
        s.hasFallback = true;
        s.fallbackPrice1e8 = p;
        emit FallbackRecorded(id, p);
    }

    /// @notice At or after D: finalize with the fallback if recorded, else
    /// cancel the series (collateral released, long payoff 0, no mint).
    function finalizeAfterDeadline(uint256 id) external {
        Series storage s = _series[id];
        if (s.state != OPEN) revert SeriesNotOpen();
        if (block.timestamp < s.expiry + DEADLINE_AFTER) revert OutsideWindow();
        if (s.hasFallback) {
            _finalize(id, s, s.fallbackPrice1e8, KIND_FALLBACK);
        } else {
            s.state = CANCELLED;
            emit SeriesFinalized(id, KIND_CANCELLED, 0, 0, 0, 0);
        }
    }

    function _finalize(uint256 id, Series storage s, uint64 p, uint8 kind) private {
        uint256 k = uint256(s.strike) * 1e8;
        uint256 diff = s.isCall ? (p > k ? p - k : 0) : (k > p ? k - p : 0);
        // floor((S - K)+ * 0.01) in 6-decimal units, once per series.
        uint256 payoff = diff / 1e4;
        uint256 coll = s.collateralPerLot;
        uint256 deficit = payoff > coll ? (payoff - coll) * s.openInterest : 0;
        uint256 draw = deficit < vaultBalance ? deficit : vaultBalance;
        uint256 minted = deficit - draw;
        vaultBalance -= draw;
        if (minted > 0) token.mintDeficit(minted);
        s.state = FINALIZED;
        s.price1e8 = p;
        s.payoffPerLot = uint128(payoff);
        s.deficit = uint128(deficit);
        s.vaultDraw = uint128(draw);
        s.minted = uint128(minted);
        emit SeriesFinalized(id, kind, p, uint128(deficit), uint128(draw), uint128(minted));
    }

    /// @notice Move finalized or cancelled positions into balances. Anyone may
    /// call; each (series, account) item is processed once. Until then the
    /// short's collateral stays locked and the long's credit is not spendable.
    function settleAccounts(uint256 id, address[] calldata accounts) external {
        Series storage s = _series[id];
        if (s.state == OPEN) revert NotSettleable();
        bool finalized = s.state == FINALIZED;
        uint256 payoff = s.payoffPerLot;
        uint256 coll = s.collateralPerLot;
        uint256 shortPays = payoff < coll ? payoff : coll;
        for (uint256 i; i < accounts.length; ++i) {
            address a = accounts[i];
            int256 pos = position[id][a];
            if (pos == 0 || accountSettled[id][a]) continue;
            accountSettled[id][a] = true;
            if (pos > 0) {
                uint256 credit = finalized ? uint256(pos) * payoff : 0;
                balance[a] += credit;
                emit AccountSettled(id, a, int256(credit));
            } else {
                uint256 lots = uint256(-pos);
                uint256 pay = finalized ? lots * shortPays : 0;
                balance[a] -= pay;
                locked[a] -= lots * coll;
                emit AccountSettled(id, a, -int256(pay));
            }
        }
    }
}
