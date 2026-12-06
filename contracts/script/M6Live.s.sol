// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {Script, console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IAuction} from "../src/interfaces/ICca.sol";
import {RoutingUnits} from "../src/RoutingUnits.sol";
import {RouteHook} from "../src/route/RouteHook.sol";
import {ScoreBook} from "../src/ScoreBook.sol";
import {SponsoredMarket} from "../src/SponsoredMarket.sol";
import {Ensip28Verifier} from "../src/ensip28/Ensip28Verifier.sol";
import {BIDDER_BASE} from "./Bidders.sol";

interface IPermit2 {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}

/// @dev What the auction keeps of a bid (the fields that matter here).
struct BidInfo {
    uint64 startBlock;
    uint24 startCumulativeMps;
    uint64 exitedBlock;
    uint256 maxPrice;
    address owner;
    uint256 amountQ96;
    uint256 tokensFilled;
}

interface IAuctionBids {
    function bids(uint256 bidId) external view returns (BidInfo memory);
    function submitBid(uint256 maxPrice, uint128 amount, address owner, bytes calldata hookData)
        external
        returns (uint256);
    function exitBid(uint256 bidId) external;
    function claimTokens(uint256 bidId) external;
    function nextBidId() external view returns (uint256);
}

/// @notice The live M6 run, one step at a time: `m6-live.sh` calls these in order. Each step that
///         sends from a provider's key is a single transaction, so it can be repeated when the
///         agent that shares the key moved its nonce. Addresses come from the environment.
/// @dev `who` names the sender: an index of the agent mnemonic, or `DEPLOYER` for the operator.
interface IProviderNamesView {
    function liveProvider(address owner, string calldata label)
        external
        view
        returns (address resolver, bytes32 node, bytes memory name);
}

interface IHookNames {
    function NAMES() external view returns (IProviderNamesView);
}

interface IResolve {
    function resolve(bytes calldata name, bytes calldata data) external view returns (bytes memory);
}

contract M6Live is Script {
    uint32 internal constant DEPLOYER = type(uint32).max;
    /// @dev One USDC per unit as a Q96 number: both have six decimals.
    uint256 internal constant ONE = 1 << 96;
    uint256 internal constant TICK = ONE / 10_000;
    uint256 internal constant FLOOR_PRICE = 100 * TICK;
    uint256 internal constant MAX_PRICE = 200 * TICK;

    // The terms of the run: small, so the test USDC lasts. A bid is at least a tenth of the cap.
    uint128 internal constant UNITS = 1000e6;
    uint128 internal constant REQUIRED_RAISED = 0.5e6;
    uint128 internal constant CAP = 2e6;
    /// @dev What a bidding account is given for gas.
    uint256 internal constant GAS_FLOOR = 0.002 ether;
    uint128 internal constant MIN_BID = 0.2e6;
    uint64 internal constant PROBATION = 1;
    // Sepolia blocks come every 15 s on average, up to over 30: the auction must end well inside the
    // epoch, as the award is only possible in the epoch after the one it opened in.
    uint256 internal constant SECONDS_PER_BLOCK = 18;
    uint256 internal constant MAX_BLOCKS = 16;
    uint256 internal constant MIN_BLOCKS = 10;
    /// @dev The bids (1.2 + 0.6 USDC) and the refused one (0.3), which the deployer pays for.
    uint256 internal constant FUNDING = 2.1e6;

    // Views

    /// @notice With `--operators`: each provider lists its bidding account on its resolver, with a
    ///         consent that verifies now. Without it every bid would be refused after the auction
    ///         is open. The deployer funds the account's USDC and gas.
    function checkBidders(string calldata labelA, uint32 a, string calldata labelB, uint32 b) external view {
        _requireBidder(labelA, a);
        _requireBidder(labelB, b);
    }

    function _requireBidder(string calldata label, uint32 index) internal view {
        address bidder = vm.addr(_key(BIDDER_BASE + index));
        IProviderNamesView names = IHookNames(address(_market().HOOK())).NAMES();
        (address resolver, bytes32 node, bytes memory name) = names.liveProvider(vm.addr(_key(index)), label);
        require(resolver != address(0), "the provider's name is not live");
        require(_isListed(resolver, name, node, bidder), string.concat(label, ": bidding account not listed"));
        require(_consents(resolver, name, node, bidder), string.concat(label, ": bidding account consent fails"));
        console.log(label, "bidding account listed", bidder);
    }

    function _isListed(address resolver, bytes memory name, bytes32 node, address bidder) internal view returns (bool) {
        bytes memory listed = _record(resolver, name, node, string.concat("accounts[", vm.toString(block.chainid), "]"));
        for (uint256 i; i < listed.length / 32; ++i) {
            uint256 word;
            assembly ("memory-safe") {
                word := mload(add(listed, mul(add(i, 1), 32)))
            }
            // forge-lint: disable-next-line(unsafe-typecast)
            if (address(uint160(word)) == bidder) return true;
        }
        return false;
    }

    function _consents(address resolver, bytes memory name, bytes32 node, address bidder) internal view returns (bool) {
        string memory key =
            string.concat("accounts[", vm.toString(block.chainid), "][", vm.toLowercase(vm.toString(bidder)), "]");
        bytes memory proof = _record(resolver, name, node, key);
        return Ensip28Verifier.verify(proof, block.chainid, node, block.chainid, bidder) == Ensip28Verifier.Reason.None;
    }

    function _record(address resolver, bytes memory name, bytes32 node, string memory key)
        internal
        view
        returns (bytes memory)
    {
        return abi.decode(
            IResolve(resolver).resolve(name, abi.encodeWithSignature("data(bytes32,string)", node, key)), (bytes)
        );
    }

    /// @notice What the run needs, and whether it has it. Reverts naming the first thing missing.
    function check(string calldata intent, uint32 alpha, uint32 beta) external view {
        SponsoredMarket market = _market();
        ScoreBook scores = market.SCORES();
        uint64 epoch = scores.currentEpoch();
        uint64 closed = scores.lastClosed();
        console.log("epoch", epoch);
        console.log("last closed", closed);
        require(closed + 1 >= epoch, "the keeper has not closed the last epoch");
        require(market.owner() == vm.addr(_operatorKey()), "the deployer does not own the market");
        (address opened,) = market.sales(keccak256(bytes(intent)), epoch + 1);
        require(opened == address(0), "already opened this epoch");

        uint32[2] memory both = [alpha, beta];
        for (uint256 i; i < both.length; ++i) {
            address provider = vm.addr(_key(both[i]));
            bool ok = scores.eligible(provider, intent, epoch - 1);
            (uint16 score, bool known) = scores.scoreOf(provider, epoch - 1);
            console.log(provider, ok ? "eligible" : "NOT eligible");
            console.log("   score", score, known ? "known" : "unknown");
            console.log("   usdc", IERC20(_usdc()).balanceOf(provider));
            require(ok, "a provider is not eligible: it needs a score at the floor for the last epoch");
        }
        address deployer = vm.addr(_operatorKey());
        console.log("deployer usdc", IERC20(_usdc()).balanceOf(deployer));
        require(IERC20(_usdc()).balanceOf(deployer) >= FUNDING, "the deployer holds too little USDC");
        require(deployer.balance >= 0.01 ether, "the deployer holds too little ETH");
    }

    // Steps

    /// @notice Give `who` the USDC for its bids, and a little ETH for gas, from the deployer, if it
    ///         holds too little.
    function fund(uint32 who, uint256 amount) external {
        IERC20 usdc = IERC20(_usdc());
        address account = vm.addr(_key(who));
        uint256 held = usdc.balanceOf(account);
        bool gas = account.balance < GAS_FLOOR;
        if (held >= amount && !gas) return;
        vm.startBroadcast(_operatorKey());
        if (held < amount) require(usdc.transfer(account, amount - held), "transfer failed");
        if (gas) payable(account).transfer(GAS_FLOOR);
        vm.stopBroadcast();
    }

    /// @notice The mnemonic index of the bidding account of the provider at `index`.
    function bidderIndex(uint32 index) external pure {
        console.log("bidder", BIDDER_BASE + index);
    }

    /// @notice Let Permit2 move `who`'s USDC.
    function allowUsdc(uint32 who) external {
        vm.startBroadcast(_key(who));
        IERC20(_usdc()).approve(vm.envAddress("PERMIT2"), type(uint256).max);
        vm.stopBroadcast();
    }

    /// @notice Open the auction of `intent` for the next epoch. It runs for up to `MAX_BLOCKS`
    ///         blocks, fewer if the epoch is already under way, and claims open a block after it.
    function open(string calldata intent) external {
        SponsoredMarket market = _market();
        ScoreBook scores = market.SCORES();
        // forge-lint: disable-next-line(block-timestamp)
        uint256 left = (uint256(scores.currentEpoch()) + 1) * scores.EPOCH_SECONDS() - block.timestamp;
        // at the slow end of Sepolia's block times, so that it ends inside the epoch
        uint256 room = left / SECONDS_PER_BLOCK;
        uint64 blocks = uint64(room < MAX_BLOCKS ? room : MAX_BLOCKS);
        require(blocks >= MIN_BLOCKS, "too late in the epoch: wait for the next one");

        SponsoredMarket.Terms memory terms = SponsoredMarket.Terms({
            units: UNITS,
            floorPrice: FLOOR_PRICE,
            tickSpacing: TICK,
            requiredRaised: REQUIRED_RAISED,
            cap: CAP,
            minBid: MIN_BID,
            probationEpochs: PROBATION
        });
        uint64 end = uint64(block.number) + blocks;
        vm.startBroadcast(_operatorKey());
        address auction = market.open(intent, terms, end, end + 1);
        vm.stopBroadcast();
        console.log("auction", auction);
        console.log("ends at block", end);
        console.log("blocks", blocks);
        console.log("sale epoch", uint256(scores.currentEpoch()) + 1);
    }

    /// @notice `who` lets the auction take `amount` through Permit2 and bids it for the provider
    ///         `owner` (an index of the mnemonic) named `label`: the bid and the units belong to it.
    function bid(uint32 who, uint32 owner, string calldata label, string calldata intent, uint128 amount) external {
        address auction = _auction(intent);
        vm.startBroadcast(_key(who));
        IPermit2(vm.envAddress("PERMIT2")).approve(_usdc(), auction, amount, uint48(block.timestamp + 1 hours));
        uint256 id = IAuctionBids(auction).submitBid(MAX_PRICE, amount, vm.addr(_key(owner)), abi.encode(label));
        vm.stopBroadcast();
        console.log("bid", id);
    }

    /// @notice Give an account the provider has not listed a little ETH and USDC, to make a bid the
    ///         hook refuses. The driver sends that bid itself, with a fixed gas limit, so that the
    ///         refusal is mined and has a hash.
    function fundOutsider(address account, uint256 ethAmount, uint256 usdcAmount) external {
        vm.startBroadcast(_operatorKey());
        (bool ok,) = account.call{value: ethAmount}("");
        require(ok, "ETH transfer failed");
        require(IERC20(_usdc()).transfer(account, usdcAmount), "USDC transfer failed");
        vm.stopBroadcast();
    }

    /// @notice The account `who` stands for.
    function whois(uint32 who) external view {
        console.log("account", vm.addr(_key(who)));
    }

    /// @notice The auction of the sale in progress.
    function auctionOf(string calldata intent) external view {
        console.log("auction", _auction(intent));
    }

    /// @notice Exit every bid that has not exited, as anyone may. Bids above the clearing price
    ///         exit in full.
    function exitAll(string calldata intent) external {
        IAuctionBids auction = IAuctionBids(_auction(intent));
        vm.startBroadcast(_operatorKey());
        for (uint256 id; id < auction.nextBidId(); ++id) {
            if (auction.bids(id).exitedBlock == 0) auction.exitBid(id);
        }
        vm.stopBroadcast();
    }

    /// @notice Claim the units of every exited bid that has not been claimed, for its owner.
    function claimAll(string calldata intent) external {
        IAuctionBids auction = IAuctionBids(_auction(intent));
        vm.startBroadcast(_operatorKey());
        for (uint256 id; id < auction.nextBidId(); ++id) {
            BidInfo memory info = auction.bids(id);
            if (info.exitedBlock != 0 && info.tokensFilled != 0) auction.claimTokens(id);
        }
        vm.stopBroadcast();
    }

    /// @notice Close the scored epochs that are due, for when the keeper lags.
    function closeScores() external {
        ScoreBook scores = _market().SCORES();
        vm.startBroadcast(_operatorKey());
        // forge-lint: disable-next-line(block-timestamp)
        while (block.timestamp >= scores.revealDeadline(scores.lastClosed() + 1)) {
            scores.close(scores.lastClosed() + 1);
        }
        vm.stopBroadcast();
    }

    /// @notice Write `featured.<intent>` from who holds the units.
    function award(string calldata intent) external {
        vm.startBroadcast(_operatorKey());
        _market().award(intent);
        vm.stopBroadcast();
    }

    /// @notice Snapshot the sponsored pool, once awarded.
    function sync(string calldata intent) external {
        vm.startBroadcast(_operatorKey());
        RouteHook(vm.envAddress("ROUTE_HOOK")).sync(string.concat("featured.", intent));
        vm.stopBroadcast();
    }

    /// @notice Collect the proceeds and split them.
    function sweep(string calldata intent) external {
        SponsoredMarket market = _market();
        vm.startBroadcast(_operatorKey());
        market.sweep(intent, market.SCORES().currentEpoch());
        vm.stopBroadcast();
    }

    /// @notice What the run produced: bids, units, weights, the pool's snapshot and the title.
    function report(string calldata intent) external view {
        SponsoredMarket market = _market();
        uint64 epoch = market.SCORES().currentEpoch();
        (address auction, RoutingUnits units) = market.sales(keccak256(bytes(intent)), epoch);
        console.log("sale of epoch", epoch);
        console.log("auction", auction);
        console.log("graduated", IAuction(auction).isGraduated());
        console.log("featured awarded for epoch", market.awardedEpoch(keccak256(bytes(intent))));
        (bool sold, address[] memory providers, uint32[] memory weights) = market.featured(intent);
        console.log("sold", sold);
        for (uint256 i; i < providers.length; ++i) {
            console.log(providers[i], weights[i], units.balanceOf(providers[i]));
        }
        (,,,, address[] memory members, uint256[] memory snapshot,,) =
            RouteHook(vm.envAddress("ROUTE_HOOK")).routing(string.concat("featured.", intent));
        for (uint256 i; i < members.length; ++i) {
            console.log("pool member", members[i], snapshot[i]);
        }
    }

    // Internal

    function _market() internal view returns (SponsoredMarket) {
        return SponsoredMarket(vm.envAddress("SPONSORED_MARKET"));
    }

    function _usdc() internal view returns (address) {
        return vm.envAddress("USDC_SEPOLIA");
    }

    /// @dev The auction being opened for the next epoch, else the one of this epoch's sale: a sale
    ///      of an earlier run that is still this epoch's must not be taken for the new one.
    function _auction(string memory intent) internal view returns (address auction) {
        SponsoredMarket market = _market();
        uint64 epoch = market.SCORES().currentEpoch();
        bytes32 key = keccak256(bytes(intent));
        (auction,) = market.sales(key, epoch + 1);
        if (auction == address(0)) (auction,) = market.sales(key, epoch);
        require(auction != address(0), "no auction opened");
    }

    function _key(uint32 who) internal view returns (uint256) {
        return who == DEPLOYER ? _operatorKey() : vm.deriveKey(vm.envString("AGENT_MNEMONIC"), who);
    }

    function _operatorKey() internal view returns (uint256) {
        // accepted with or without the 0x prefix
        string memory hexKey = vm.envString("DEPLOYER_PRIVATE_KEY");
        if (bytes(hexKey).length == 64) hexKey = string.concat("0x", hexKey);
        return vm.parseUint(hexKey);
    }
}
