// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {Test} from "forge-std/Test.sol";
import {Swrr} from "../../src/route/Swrr.sol";

/// @dev A literal transcription of `Ether8.Swrr` in `lean/Ether8/Swrr.lean`: `live`, the
///      recursive `best`, `pick` and `step`. Weight 0 is "not in the set" and also how a removed
///      member is modelled.
library LeanSwrr {
    function live(uint256[] memory w, uint256 allowed, uint256 i) internal pure returns (bool) {
        return i < w.length && (allowed >> i) & 1 == 1 && 0 < w[i];
    }

    function key(uint256[] memory w, int256[] memory c, uint256 i) internal pure returns (int256) {
        return c[i] + int256(w[i]);
    }

    /// @dev `best o c k`, with `none` as `found = false`.
    function best(uint256[] memory w, int256[] memory c, uint256 allowed, uint256 k)
        internal
        pure
        returns (bool found, uint256 j)
    {
        if (k == 0) return (false, 0);
        (found, j) = best(w, c, allowed, k - 1);
        uint256 last = k - 1;
        if (!found) return live(w, allowed, last) ? (true, last) : (false, 0);
        if (live(w, allowed, last) && key(w, c, j) < key(w, c, last)) return (true, last);
        return (true, j);
    }

    function step(uint256[] memory w, int256[] memory c, uint256 allowed)
        internal
        pure
        returns (bool found, uint256 p, int256[] memory next)
    {
        (found, p) = best(w, c, allowed, w.length);
        next = new int256[](c.length);
        int256 total;
        for (uint256 i; i < w.length; ++i) {
            total += int256(w[i]);
        }
        for (uint256 i; i < c.length; ++i) {
            next[i] = found ? key(w, c, i) - (i == p ? total : int256(0)) : c[i];
        }
    }
}

/// @dev Keeps credits in packed storage, as the hook does.
contract SwrrHarness {
    uint256[4] internal _credits;
    uint256 internal _weights;

    function setUp(uint256[] memory w) external {
        uint256 packed;
        for (uint256 i; i < w.length; ++i) {
            packed |= w[i] << (16 * i);
        }
        _weights = packed;
        delete _credits;
    }

    function step(uint256 n, uint256 inactive, uint256 allowed)
        external
        returns (bool found, uint256 winner, bytes32 proof, int256[] memory credits)
    {
        uint256[] memory w = Swrr.weights(_weights, n, inactive);
        credits = Swrr.loadCredits(_credits, n);
        proof = Swrr.proof(credits);
        (found, winner) = Swrr.step(w, credits, allowed);
        Swrr.storeCredits(_credits, credits);
    }

    function creditsOf(uint256 n) external view returns (int256[] memory) {
        return Swrr.loadCredits(_credits, n);
    }
}

contract SwrrTest is Test {
    SwrrHarness internal h;
    uint256 internal nobody;

    function setUp() public {
        h = new SwrrHarness();
    }

    /// @dev Every order of every Lean trace: the winner and the credits after it.
    function test_leanTraces() public {
        string memory json = vm.readFile(string.concat(vm.projectRoot(), "/../lean/vectors/swrr.traces.json"));
        uint256 traces;
        while (vm.keyExistsJson(json, string.concat(".traces[", vm.toString(traces), "]"))) {
            _checkTrace(json, string.concat(".traces[", vm.toString(traces), "]"));
            ++traces;
        }
        assertEq(traces, 10);
        // the `nobody_allowed` trace has one order nobody may take
        assertEq(nobody, 1);
    }

    function _checkTrace(string memory json, string memory path) internal {
        uint256[] memory w = vm.parseJsonUintArray(json, string.concat(path, ".weights"));
        h.setUp(w);
        int256[] memory ref = new int256[](w.length);
        for (uint256 j;; ++j) {
            string memory order = string.concat(path, ".orders[", vm.toString(j), "]");
            if (!vm.keyExistsJson(json, order)) break;
            ref = _checkOrder(json, order, w, ref);
        }
    }

    function _checkOrder(string memory json, string memory order, uint256[] memory w, int256[] memory ref)
        internal
        returns (int256[] memory next)
    {
        uint256 allowed = ~_mask(json, string.concat(order, ".excluded"));
        uint256 removed = _mask(json, string.concat(order, ".removed"));
        (bool found, uint256 winner,, int256[] memory credits) = h.step(w.length, removed, allowed);

        // the transcription agrees on the same order
        bool refFound;
        uint256 refWinner;
        (refFound, refWinner, next) = LeanSwrr.step(Swrr.weights(_pack(w), w.length, removed), ref, allowed);
        assertEq(found, refFound, order);
        if (found) assertEq(winner, refWinner, order);

        // and both agree with Lean's own output
        _checkWinner(json, order, found, winner);
        string[] memory expected = vm.parseJsonStringArray(json, string.concat(order, ".credits"));
        for (uint256 i; i < w.length; ++i) {
            assertEq(credits[i], vm.parseInt(expected[i]), order);
            assertEq(next[i], credits[i], order);
        }
    }

    function _checkWinner(string memory json, string memory order, bool found, uint256 winner) internal {
        try vm.parseJsonUint(json, string.concat(order, ".winner")) returns (uint256 expected) {
            assertTrue(found, order);
            assertEq(winner, expected, order);
        } catch {
            // `null`: nobody was allowed
            assertFalse(found, order);
            ++nobody;
        }
    }

    function _mask(string memory json, string memory path) internal pure returns (uint256 m) {
        uint256[] memory list = vm.parseJsonUintArray(json, path);
        for (uint256 i; i < list.length; ++i) {
            // forge-lint: disable-next-line(incorrect-shift)
            m |= 1 << list[i];
        }
    }

    function _pack(uint256[] memory w) internal pure returns (uint256 packed) {
        for (uint256 i; i < w.length; ++i) {
            packed |= w[i] << (16 * i);
        }
    }

    /// @dev The library, through packed storage, against the transcription of Lean `step`, over
    ///      random weights (some 0), removals and allow-sets.
    function testFuzz_matchesLeanStep(uint256 seed, uint8 nRaw, uint8 ordersRaw) public {
        uint256 n = bound(nRaw, 1, 16);
        uint256 orders = bound(ordersRaw, 1, 64);
        uint256[] memory w = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, "w", i)));
            w[i] = r % 5 == 0 ? 0 : r % 10_001;
        }
        h.setUp(w);
        int256[] memory ref = new int256[](n);
        for (uint256 j; j < orders; ++j) {
            ref = _compareOne(w, ref, uint256(keccak256(abi.encode(seed, "o", j))));
        }
    }

    function _compareOne(uint256[] memory w, int256[] memory ref, uint256 r) internal returns (int256[] memory) {
        uint256 n = w.length;
        // mostly everyone allowed and active, as in M5; sometimes not
        uint256 inactive = r % 3 == 0 ? (r >> 8) & 0xffff : 0;
        uint256 allowed = r % 4 == 0 ? (r >> 32) | ~uint256(0xffff) : Swrr.ALL;

        (bool found, uint256 winner, bytes32 proof, int256[] memory credits) = h.step(n, inactive, allowed);
        assertEq(proof, keccak256(abi.encodePacked(ref)));

        uint256[] memory active = Swrr.weights(_pack(w), n, inactive);
        (bool refFound, uint256 refWinner, int256[] memory next) = LeanSwrr.step(active, ref, allowed);
        assertEq(found, refFound);
        if (found) assertEq(winner, refWinner);
        assertEq(credits, next);
        return next;
    }

    /// @dev Lean `pick` on an order that allows nobody changes nothing, and the tie rule.
    function test_tiesGoToLowestIndex() public {
        uint256[] memory w = new uint256[](4);
        (w[0], w[1], w[2], w[3]) = (1, 1, 1, 1);
        h.setUp(w);
        for (uint256 j; j < 4; ++j) {
            (, uint256 winner,,) = h.step(4, 0, Swrr.ALL);
            assertEq(winner, j);
        }
        (bool found,,,) = h.step(4, 0, 0);
        assertFalse(found);
        int256[] memory c = h.creditsOf(4);
        for (uint256 i; i < 4; ++i) {
            assertEq(c[i], 0);
        }
    }
}
