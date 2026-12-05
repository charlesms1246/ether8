// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IEnhancedAccessControl} from "@ensv2/access-control/interfaces/IEnhancedAccessControl.sol";
import {IPermissionedRegistry} from "@ensv2/registry/interfaces/IPermissionedRegistry.sol";
import {IStandardRegistry} from "@ensv2/registry/interfaces/IStandardRegistry.sol";
import {IRegistry} from "@ensv2/registry/interfaces/IRegistry.sol";
import {IPermissionedResolver} from "@ensv2/resolver/interfaces/IPermissionedResolver.sol";
import {IAddressSetter} from "@ensv2/resolver/interfaces/setters/IAddressSetter.sol";
import {ITextSetter} from "@ensv2/resolver/interfaces/setters/ITextSetter.sol";
import {AliasManager} from "../src/AliasManager.sol";
import {TitleAwarder} from "../src/TitleAwarder.sol";
import {Ether8Tree} from "../script/Ether8Tree.sol";
import {Resolving} from "./base/Resolving.sol";

interface IAgentOwner {
    function ownerOf(uint256 agentId) external view returns (address);
}

/// @dev Builds the tree on a Sepolia fork, with the same code the deployment runs, and reads every
///      result through the live Universal Resolver.
contract EnsTreeTest is Resolving {
    string internal constant CANONICAL = "best.swap-eth-usd";
    string internal constant RULE = "organic-v1";

    Tree internal t;
    address internal operator;
    address internal alpha = makeAddr("ether8-alpha");
    address internal beta = makeAddr("ether8-beta");
    uint256 internal alphaAgent;

    function setUp() public {
        if (!vm.envExists("SEPOLIA_RPC_URL")) vm.skip(true);
        vm.createSelectFork("sepolia");
        c = _config();
        c.salt = "ether8-fork-test";
        operator = vm.envAddress("ROOT_NAME_OWNER");

        vm.startPrank(operator);
        t = _deployTree(c, operator);
        _addIntent(c, operator, "swap-eth-usd", "best");
        _linkAlias(c, operator, "1st.swap-eth-usd", CANONICAL);
        _linkAlias(c, operator, "ethtousdswap", CANONICAL);
        _spawnProvider(c, operator, "alpha", alpha);
        _spawnProvider(c, operator, "beta", beta);
        vm.stopPrank();

        vm.prank(alpha);
        alphaAgent = _registerAgent(c, "alpha");
        vm.startPrank(operator);
        _sealProvider(c, operator, "alpha", alpha, alphaAgent);
        vm.stopPrank();
        vm.startPrank(alpha);
        _writeProviderRecords(c, operator, "alpha", alpha, alphaAgent);
        vm.stopPrank();
    }

    // Resolution

    function test_reservedCanonicalIsPendingWithoutAddress() public view {
        assertGt(t.resolver.getRecordId(_node(c, CANONICAL)), 0);
        assertEq(_text(CANONICAL, "status"), "pending");
        assertEq(_text(CANONICAL, "canonical"), "best.swap-eth-usd.ether8.eth");
        assertEq(_addr(CANONICAL), address(0));
    }

    function test_awardedCanonicalResolvesToRouting() public {
        _award(alpha, beta);

        assertEq(_text(CANONICAL, "status"), "live");
        assertEq(_text(CANONICAL, "ranking"), "organic");
        assertEq(_text(CANONICAL, "rankingRule"), RULE);
        assertEq(_text(CANONICAL, "root"), "ether8.eth");
        assertEq(_text(CANONICAL, "epoch"), vm.toString(block.timestamp / c.epochSeconds));
        assertEq(_addr(CANONICAL), alpha);

        (address[] memory providers, uint32[] memory weights) =
            abi.decode(_data(CANONICAL, "weights"), (address[], uint32[]));
        assertEq(providers[0], alpha);
        assertEq(providers[1], beta);
        assertEq(weights[0], 7000);
        assertEq(weights[1], 3000);

        // the title lasts the epoch, the answer one epoch longer
        uint256 epoch = block.timestamp / c.epochSeconds;
        assertEq(abi.decode(_data(CANONICAL, "validUntil"), (uint64)), (epoch + 2) * c.epochSeconds);
        assertEq(_text(CANONICAL, "claimed"), "true");
        assertEq(_titles().getState(_labelId("best")).expiry, (epoch + 1) * c.epochSeconds);
        assertEq(_titles().getState(_labelId("best")).latestOwner, address(t.awarder));
    }

    function test_aliasesServeTheSameRecord() public {
        _award(alpha, beta);
        uint256 recordId = t.resolver.getRecordId(_node(c, CANONICAL));

        string[3] memory aliases = ["1st.swap-eth-usd", "ethtousdswap", "swap-eth-usd"];
        for (uint256 i; i < aliases.length; ++i) {
            assertEq(t.resolver.getRecordId(_node(c, aliases[i])), recordId);
            assertEq(_addr(aliases[i]), alpha);
            assertEq(_data(aliases[i], "weights"), _data(CANONICAL, "weights"));
            assertEq(_text(aliases[i], "canonical"), "best.swap-eth-usd.ether8.eth");
        }
    }

    function test_unknownNamesResolveToTheDefaultRecord() public {
        _award(alpha, beta);
        string[3] memory unknown = ["fastest.ethusdcswp", "bset.swap-eth-usd", "nobody.providers"];
        for (uint256 i; i < unknown.length; ++i) {
            assertEq(_text(unknown[i], "status"), "unresolved");
            assertEq(_text(unknown[i], "search"), string.concat("https://", c.domain));
            assertEq(_addr(unknown[i]), address(0));
        }
    }

    function test_titleExpiresAndIsAwardedAgain() public {
        _award(alpha, beta);
        uint256 recordId = t.resolver.getRecordId(_node(c, CANONICAL));

        vm.expectPartialRevert(IStandardRegistry.LabelAlreadyRegistered.selector);
        _award(beta, alpha);

        vm.warp(_titles().getState(_labelId("best")).expiry);
        assertEq(uint8(_titles().getState(_labelId("best")).status), uint8(IPermissionedRegistry.Status.AVAILABLE));

        _award(beta, alpha);
        assertEq(_titles().getState(_labelId("best")).latestOwner, address(t.awarder));
        assertEq(_addr(CANONICAL), beta);
        assertEq(t.resolver.getRecordId(_node(c, CANONICAL)), recordId);
        assertEq(_addr("ethtousdswap"), beta);
    }

    /// @dev This test contract accepts no ERC-1155 tokens.
    function test_providerThatRejectsTokensCanWin() public {
        _award(address(this), beta);
        assertEq(_addr(CANONICAL), address(this));
    }

    function test_bareIntentOnlyFollowsBest() public {
        vm.startPrank(operator);
        _addIntent(c, operator, "swap-eth-usd", "lowgas");
        // a sponsored qualifier added first
        _addIntent(c, operator, "bridge-eth", "featured");
        assertEq(t.resolver.getRecordId(_node(c, "bridge-eth")), 0);
        _addIntent(c, operator, "bridge-eth", "best");
        vm.stopPrank();

        assertEq(t.resolver.getRecordId(_node(c, "bridge-eth")), t.resolver.getRecordId(_node(c, "best.bridge-eth")));
        assertGt(t.resolver.getRecordId(_node(c, "lowgas.swap-eth-usd")), 0);
        assertEq(t.resolver.getRecordId(_node(c, "swap-eth-usd")), t.resolver.getRecordId(_node(c, CANONICAL)));
    }

    function test_clearLeavesNoProviderAndNoAddress() public {
        _award(alpha, beta);
        vm.warp(_titles().getState(_labelId("best")).expiry);

        vm.prank(operator);
        t.awarder.clear("swap-eth-usd", "best");

        assertEq(_text("ethtousdswap", "status"), "unresolved");
        assertEq(_data(CANONICAL, "weights"), "");
        assertEq(_addr(CANONICAL), address(0));
        assertEq(uint8(_titles().getState(_labelId("best")).status), uint8(IPermissionedRegistry.Status.AVAILABLE));
    }

    function test_unlinkReturnsAnAliasToUnknown() public {
        _award(alpha, beta);
        bytes memory aliasName = _dns(c, "ethtousdswap");

        vm.startPrank(operator);
        t.aliases.unlink(aliasName);
        assertEq(t.resolver.getRecordId(_node(c, "ethtousdswap")), 0);
        assertEq(_text("ethtousdswap", "status"), "unresolved");
        assertEq(_addr("ethtousdswap"), address(0));

        // a canonical name cannot be unlinked, nor the default record
        _expectNameInUse(_dns(c, CANONICAL));
        t.aliases.unlink(_dns(c, CANONICAL));
        vm.expectPartialRevert(AliasManager.InvalidName.selector);
        t.aliases.unlink(hex"00");
        vm.stopPrank();

        vm.expectPartialRevert(Ownable.OwnableUnauthorizedAccount.selector);
        t.aliases.unlink(_dns(c, "1st.swap-eth-usd"));
    }

    // Permissions

    function test_providerWritesOnlyItsOwnRecords() public {
        address alphaResolver = address(_providerResolver(c, operator, "alpha"));
        address betaResolver = address(_providerResolver(c, operator, "beta"));
        bytes memory alphaName = _dns(c, "alpha.providers");
        bytes memory betaName = _dns(c, "beta.providers");
        assertTrue(alphaResolver != betaResolver);

        vm.startPrank(alpha);
        ITextSetter(alphaResolver).setText(alphaName, "agent-context", "mine");

        // another provider's resolver
        vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
        ITextSetter(betaResolver).setText(betaName, "agent-context", "theirs");
        // the operator's key on its own resolver
        vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
        ITextSetter(alphaResolver).setText(alphaName, "parent", "elsewhere.eth");
        // the tree's records
        vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
        ITextSetter(address(t.resolver)).setText(_dns(c, CANONICAL), "status", "live");
        vm.stopPrank();
    }

    function test_operatorWritesOnlyItsKeysOnASealedProvider() public {
        IPermissionedResolver resolver = _providerResolver(c, operator, "alpha");
        bytes memory name = _dns(c, "alpha.providers");
        ITextSetter texts = ITextSetter(address(resolver));

        vm.startPrank(operator);
        texts.setText(name, "parent", "x");
        texts.setText(name, "settings", "x");

        vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
        texts.setText(name, "agent-endpoint[mcp]", "x");
        vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
        IAddressSetter(address(resolver)).setAddress(name, COIN_TYPE_ETH, abi.encodePacked(operator));
        // and it can no longer give itself the key
        vm.expectPartialRevert(IEnhancedAccessControl.EACCannotGrantRoles.selector);
        resolver.grantSetterRoles(abi.encodeCall(ITextSetter.setText, (name, "agent-endpoint[mcp]", "")), operator);
        vm.stopPrank();

        assertEq(_text("alpha.providers", "agent-endpoint[mcp]"), _endpoint(c, "alpha"));
    }

    function test_sealedProviderRunsAgain() public {
        vm.startPrank(operator);
        _spawnProvider(c, operator, "alpha", alpha);
        _sealProvider(c, operator, "alpha", alpha, alphaAgent);
        vm.stopPrank();

        vm.startPrank(alpha);
        _writeProviderRecords(c, operator, "alpha", alpha, alphaAgent);
        vm.stopPrank();
    }

    function test_labelCannotMoveToAnotherAccount() public {
        vm.expectPartialRevert(Ether8Tree.StaleDeployment.selector);
        this.spawnExternal("alpha", beta);
    }

    function test_providerLabelsMustBePlain() public {
        string[4] memory bad = ["Alpha", "a.b", "", "xn--lpha"];
        for (uint256 i; i < bad.length; ++i) {
            vm.expectPartialRevert(Ether8Tree.InvalidLabel.selector);
            this.checkLabelExternal(bad[i]);
        }
    }

    /// @dev No prank: a bad label is rejected before the first call.
    function checkLabelExternal(string calldata label) external {
        _spawnProvider(c, operator, label, alpha);
    }

    /// @dev External so that a revert inside the multi-call helper can be expected.
    function spawnExternal(string calldata label, address provider) external {
        vm.startPrank(operator);
        _spawnProvider(c, operator, label, provider);
        vm.stopPrank();
    }

    function test_noAccountWritesTheTreeDirectly() public {
        bytes memory name = _dns(c, CANONICAL);
        IPermissionedRegistry titles = _titles();

        vm.startPrank(operator);
        vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
        ITextSetter(address(t.resolver)).setText(name, "status", "live");
        vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
        t.resolver.linkToNode(name, bytes32(0));
        vm.expectPartialRevert(IEnhancedAccessControl.EACUnauthorizedAccountRoles.selector);
        titles.register("best", operator, IRegistry(address(0)), address(0), 0, NO_EXPIRY);
        vm.stopPrank();

        assertTrue(titles.isEmancipated());
    }

    // Providers

    function test_providerRecordsResolve() public view {
        assertEq(_text("alpha.providers", "parent"), "providers.ether8.eth");
        assertEq(_text("alpha.providers", "agent-endpoint[mcp]"), _endpoint(c, "alpha"));
        assertEq(_text("alpha.providers", _registrationKey(c, alphaAgent)), "1");
        assertEq(_data("alpha.providers", "payment-preference"), _erc7930(c.usdc));
        assertEq(_addr("alpha.providers"), alpha);
        // the other direction of the link
        assertEq(IAgentOwner(c.identityRegistry).ownerOf(alphaAgent), alpha);
    }

    function test_erc7930EncodesSepolia() public view {
        assertEq(
            _erc7930(0x8004A818BFB912233c491871b3d84c89A494BD9e),
            hex"0001000003aa36a7148004a818bfb912233c491871b3d84c89a494bd9e"
        );
    }

    function test_prunedProviderStopsResolving() public {
        assertEq(_addr("alpha.providers"), alpha);

        vm.prank(operator);
        t.providerRegistry.unregister(_labelId("alpha"));

        assertEq(_addr("alpha.providers"), address(0));
        assertEq(_text("alpha.providers", "status"), "unresolved");
    }

    // Rules

    function test_aliasRules() public {
        bytes32 canonical = _node(c, CANONICAL);
        bytes32 unknown = _node(c, "best.unknown");

        vm.startPrank(operator);
        vm.expectRevert(abi.encodeWithSelector(AliasManager.UnknownCanonical.selector, unknown));
        t.aliases.link(_dns(c, "x"), unknown);
        // an alias is not a target
        bytes32 aliasNode = _node(c, "ethtousdswap");
        vm.expectRevert(abi.encodeWithSelector(AliasManager.UnknownCanonical.selector, aliasNode));
        t.aliases.link(_dns(c, "x"), aliasNode);

        _expectNameInUse(_dns(c, CANONICAL));
        t.aliases.link(_dns(c, CANONICAL), canonical);
        _expectNameInUse(_dns(c, CANONICAL));
        t.aliases.reserve(_dns(c, CANONICAL));
        _expectNameInUse(_dns(c, "ethtousdswap"));
        t.aliases.reserve(_dns(c, "ethtousdswap"));
        vm.stopPrank();
    }

    function test_namesMustBePlainAndBelowTheRoot() public {
        bytes[6] memory bad = [
            bytes(hex"00"), // the default record
            NameCoder.encode("ether8.eth"),
            NameCoder.encode("best.other.eth"),
            _dns(c, "Best.swap-eth-usd"),
            _dns(c, unicode"bеst.swap-eth-usd"), // Cyrillic e
            _dns(c, "xn--bst-ted.swap-eth-usd")
        ];
        bytes32 canonical = _node(c, CANONICAL);

        vm.startPrank(operator);
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(AliasManager.InvalidName.selector, bad[i]));
            t.aliases.link(bad[i], canonical);
            vm.expectRevert(abi.encodeWithSelector(AliasManager.InvalidName.selector, bad[i]));
            t.aliases.reserve(bad[i]);
        }
        vm.stopPrank();
    }

    function test_onlyTheOperatorAllocates() public {
        bytes memory name = _dns(c, "new");
        vm.expectPartialRevert(Ownable.OwnableUnauthorizedAccount.selector);
        t.aliases.reserve(name);
        vm.expectPartialRevert(Ownable.OwnableUnauthorizedAccount.selector);
        t.aliases.link(name, _node(c, CANONICAL));
        (address[] memory providers, uint32[] memory weights) = _routing(alpha, beta);
        vm.expectPartialRevert(Ownable.OwnableUnauthorizedAccount.selector);
        t.awarder.award("swap-eth-usd", "best", providers, weights, RULE, true);
    }

    function test_awardRejectsBadInput() public {
        (address[] memory providers, uint32[] memory weights) = _routing(alpha, beta);

        vm.startPrank(operator);
        vm.expectPartialRevert(TitleAwarder.NotReserved.selector);
        t.awarder.award("swap-eth-usd", "second", providers, weights, RULE, true);

        weights[0] = 6999;
        vm.expectRevert(TitleAwarder.InvalidWeights.selector);
        t.awarder.award("swap-eth-usd", "best", providers, weights, RULE, true);

        weights[0] = 7000;
        providers[1] = address(0);
        vm.expectRevert(TitleAwarder.InvalidProviders.selector);
        t.awarder.award("swap-eth-usd", "best", providers, weights, RULE, true);

        providers[1] = providers[0];
        vm.expectRevert(TitleAwarder.InvalidProviders.selector);
        t.awarder.award("swap-eth-usd", "best", providers, weights, RULE, true);

        vm.expectRevert(TitleAwarder.InvalidProviders.selector);
        t.awarder.award("swap-eth-usd", "best", new address[](0), new uint32[](0), RULE, true);

        vm.expectRevert(TitleAwarder.InvalidProviders.selector);
        t.awarder.award("swap-eth-usd", "best", new address[](17), new uint32[](17), RULE, true);
        vm.stopPrank();
    }

    function test_deploymentRunsAgain() public {
        uint256 records = t.resolver.getRecordCount();

        vm.startPrank(operator);
        Tree memory again = _deployTree(c, operator);
        _addIntent(c, operator, "swap-eth-usd", "best");
        _linkAlias(c, operator, "ethtousdswap", CANONICAL);
        _spawnProvider(c, operator, "alpha", alpha);
        vm.stopPrank();

        assertEq(address(again.resolver), address(t.resolver));
        assertEq(address(again.awarder), address(t.awarder));
        assertEq(t.resolver.getRecordCount(), records);
    }

    // Helpers

    function _routing(address first, address second)
        internal
        pure
        returns (address[] memory providers, uint32[] memory weights)
    {
        providers = new address[](2);
        weights = new uint32[](2);
        (providers[0], providers[1]) = (first, second);
        (weights[0], weights[1]) = (7000, 3000);
    }

    function _award(address first, address second) internal {
        (address[] memory providers, uint32[] memory weights) = _routing(first, second);
        vm.prank(operator);
        t.awarder.award("swap-eth-usd", "best", providers, weights, RULE, true);
    }

    function _expectNameInUse(bytes memory name) internal {
        vm.expectRevert(abi.encodeWithSelector(AliasManager.NameInUse.selector, name));
    }

    function _titles() internal view returns (IPermissionedRegistry) {
        return IPermissionedRegistry(address(t.rootRegistry.getSubregistry("swap-eth-usd")));
    }
}
