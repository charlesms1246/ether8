// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {console} from "forge-std/console.sol";
import {RouteBase} from "./base/RouteBase.sol";

/// @dev DC27-s: credits carry across syncs with no decay or clamp. Over many epochs with random
///      member sets, rankings, weights, opt-outs and order counts, every credit stays within
///      16 · 10,000.
contract CreditBoundTest is RouteBase {
    int256 internal constant BOUND = 16 * 10_000;
    address internal buyer;
    address[] internal pool;
    int256 internal largest;

    function setUp() public {
        _deploy();
        buyer = _actor("bound-buyer");
        pool = _providers(16, "bound-");
        _nextEpoch();
        _nextEpoch();
    }

    /// forge-config: default.fuzz.runs = 6
    function testFuzz_creditsStayBounded(uint256 seed) public {
        for (uint256 epoch; epoch < 40; ++epoch) {
            uint256 r = uint256(keccak256(abi.encode(seed, epoch)));
            _sync(r);
            uint256 orders = (r >> 64) % 14;
            for (uint256 j; j < orders; ++j) {
                uint256 q = uint256(keccak256(abi.encode(r, j)));
                // now and then a member opts out mid-epoch and is frozen
                if (q % 9 == 0) {
                    address who = pool[(q >> 8) % pool.length];
                    (uint64 amount,,,, bool out,,) = hook.bondOf(intentKey, who);
                    if (!out && amount != 0) {
                        vm.prank(who);
                        hook.optOut(INTENT);
                    }
                }
                (bool found,) = _nextPick();
                if (!found) break;
                (bytes32 id,) = _buy(buyer);
                // delivered at once, so bond reservations never run out
                _deliver(id);
                _checkBound();
            }
            _nextEpoch();
        }
        console.log("largest |credit| seen:", vm.toString(largest));
    }

    /// @dev Opted-out members come back now and then; a random subset is ranked in random order
    ///      with random weights.
    function _sync(uint256 r) internal {
        for (uint256 i; i < pool.length; ++i) {
            (,,,, bool out,,) = hook.bondOf(intentKey, pool[i]);
            if (out && (r >> (i + 8)) % 2 == 0) {
                vm.prank(pool[i]);
                hook.optIn(INTENT, 1);
            }
        }
        uint256 n = 1 + (r >> 32) % pool.length;
        address[] memory ranked = new address[](n);
        uint32[] memory weights = new uint32[](n);
        uint256 start = (r >> 40) % pool.length;
        for (uint256 i; i < n; ++i) {
            ranked[i] = pool[(start + i * 3) % pool.length];
            weights[i] = uint32(1 + uint256(keccak256(abi.encode(r, "w", i))) % 10_000);
        }
        // the ranking may name a member twice when 3 divides the pool size; keep distinct ones
        ranked = _distinct(ranked);
        assembly ("memory-safe") {
            mstore(weights, mload(ranked))
        }
        _publishAndSync(ranked, weights);
        _checkBound();
    }

    function _distinct(address[] memory list) internal pure returns (address[] memory out) {
        out = new address[](list.length);
        uint256 n;
        for (uint256 i; i < list.length; ++i) {
            bool seen;
            for (uint256 j; j < n; ++j) {
                if (out[j] == list[i]) seen = true;
            }
            if (!seen) out[n++] = list[i];
        }
        assembly ("memory-safe") {
            mstore(out, n)
        }
    }

    function _checkBound() internal {
        (,,,,,, int256[] memory credits,) = hook.routing(INTENT);
        for (uint256 i; i < credits.length; ++i) {
            int256 c = credits[i] < 0 ? -credits[i] : credits[i];
            if (c > largest) largest = c;
            assertLe(c, BOUND);
        }
    }
}
