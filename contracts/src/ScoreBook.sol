// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {ProviderBook} from "./ProviderBook.sol";

/// @notice Provider reliability, measured by bonded probers who commit and then reveal.
///
/// In each epoch the probers assigned to a provider commit to what they measured, reveal it after
/// the commit window, and `close` takes the median of each metric. A prober that commits and does
/// not reveal loses part of its bond. So does one that reveals far from the median, but only when
/// most reveals agree with the median; otherwise there is no score and nobody is judged.
///
/// A drawn prober that does not even commit, when most of its draw did, is left out of the draws for
/// a while. Epochs that nobody was drawn for are skipped when the closes have fallen behind.
///
/// The assignment for epoch `e` is drawn when epoch `e-2` closes, from a seed made of that epoch's
/// revealed salts and the hash of a block fixed by its first reveal. Who can be drawn is settled
/// before that seed can be known: joining and leaving both take effect `JOIN_DELAY` epochs later,
/// and a prober that shares a cluster with the provider is dropped from the draw, not replaced.
///
/// @dev Per-epoch data lives in a ring of `RING` slots, each entry tagged with its epoch. Epochs
///      close in order, and an assignment exists only two closes after the data it replaces, so
///      nothing is overwritten before it is closed.
// Windows are judged by block time, which a proposer can move by far less than they last.
// forge-lint: disable-start(block-timestamp)
contract ScoreBook {
    struct Params {
        uint32 epochSeconds;
        /// @dev Commits are accepted in the first `commitWindow` seconds of the epoch.
        uint32 commitWindow;
        /// @dev Reveals are accepted from there up to this many seconds into the epoch.
        uint32 revealEnd;
        uint8 probersPerProvider;
        uint8 minReveals;
        /// @dev The lowest score a provider can be routed with, out of 10,000.
        uint16 floor;
        /// @dev The latency at which the latency factor of the score is one half.
        uint32 latencyRef;
        /// @dev A revealed latency may differ from the median by this much, or by half of it.
        uint32 latencyTolerance;
        uint16 availabilityTolerance;
        uint96 minBond;
        uint96 slashAmount;
    }

    struct Candidate {
        uint256 index;
        address account;
        uint256 cluster;
    }

    /// @dev The providers that were drawn for, which the epoch is judged on even if they leave.
    struct Draw {
        uint64 epoch;
        address[] providers;
    }

    struct Prober {
        address account;
        uint32 joined;
        uint32 exited;
        /// @dev The first epoch it can be drawn for again after missing a commit.
        uint32 benched;
    }

    struct Assignment {
        uint64 epoch;
        uint32 probers;
    }

    struct Commitment {
        uint64 epoch;
        bytes24 hash;
    }

    struct Report {
        uint64 epoch;
        uint32 latencyP50;
        uint16 availabilityBps;
        bool schemaOk;
    }

    /// @dev One slot. 128 bits of the shares are plenty next to the block hash.
    struct Randomness {
        uint64 epoch;
        uint64 targetBlock;
        bytes16 shares;
    }

    struct Score {
        uint64 epoch;
        uint16 value;
    }

    enum Offence {
        NoReveal,
        Deviation
    }

    uint256 public constant MAX_PROBERS = 32;
    uint256 internal constant RING = 4;
    /// @dev Joining and leaving take effect for epochs this far ahead, so who is in a draw is fixed
    ///      before the seed of that draw can be known.
    uint256 internal constant JOIN_DELAY = 3;
    /// @dev A bond stays this many epochs after the last one its prober can have been drawn for.
    uint256 internal constant UNBONDING = 2;
    /// @dev How many draws a prober that did not commit is left out of.
    uint64 internal constant BENCH = 6;
    /// @dev The bytes 0 to 31, from the lowest up.
    uint256 private constant IDENTITY = 0x1f1e1d1c1b1a191817161514131211100f0e0d0c0b0a09080706050403020100;
    /// @dev EIP-2935 block hash history.
    address internal constant HISTORY = 0x0000F90827F1C53a10cb7A02335B175320002935;

    ProviderBook public immutable PROVIDERS;
    uint32 public immutable EPOCH_SECONDS;
    uint32 public immutable COMMIT_WINDOW;
    uint32 public immutable REVEAL_END;
    uint8 public immutable PROBERS_PER_PROVIDER;
    uint8 public immutable MIN_REVEALS;
    uint16 public immutable FLOOR;
    uint32 public immutable LATENCY_REF;
    uint32 public immutable LATENCY_TOLERANCE;
    uint16 public immutable AVAILABILITY_TOLERANCE;
    uint96 public immutable minProberBond;
    uint96 public immutable SLASH_AMOUNT;

    /// @notice The last closed epoch, or the last one skipped.
    uint64 public lastClosed;
    /// @dev No seed is kept for the epochs before this one: they were skipped.
    uint64 internal _resumedAt;
    /// @notice Slashed bonds held for prober rewards.
    uint256 public rewardPool;

    Prober[MAX_PROBERS] public probers;
    /// @dev Index in `probers` plus one.
    mapping(address account => uint256) internal _indexOf;
    mapping(address account => uint256) public bondOf;

    mapping(uint256 slot => bytes32) internal _seeds;
    mapping(uint256 slot => Randomness) internal _randomness;
    mapping(uint256 slot => Draw) internal _draws;
    mapping(uint256 slot => mapping(address provider => Assignment)) internal _assignments;
    mapping(uint256 slot => mapping(address provider => mapping(uint256 prober => Commitment))) internal _commitments;
    mapping(uint256 slot => mapping(address provider => mapping(uint256 prober => Report))) internal _reports;
    mapping(uint256 slot => mapping(address provider => Score)) internal _scores;

    event ProberRegistered(address indexed prober, uint256 bond);
    event ProberExited(address indexed prober);
    event Assigned(uint64 indexed epoch, address indexed provider, uint32 probers);
    event Committed(uint64 indexed epoch, address indexed provider, address indexed prober);
    event Revealed(
        uint64 indexed epoch,
        address indexed provider,
        address indexed prober,
        uint32 latencyP50,
        uint16 availabilityBps,
        bool schemaOk
    );
    event Scored(uint64 indexed epoch, address indexed provider, uint16 score, uint256 reveals);
    event Slashed(
        uint64 indexed epoch, address indexed provider, address indexed prober, uint256 amount, Offence offence
    );
    event Closed(uint64 indexed epoch, bytes32 seed);
    event SeedDegraded(uint64 indexed epoch);
    event Skipped(uint64 indexed from, uint64 to);
    /// @notice `prober` did not commit for `provider` in `epoch` and is not drawn before `until`.
    event Benched(uint64 indexed epoch, address indexed provider, address indexed prober, uint64 until);

    error InvalidParams();
    error BondTooLow();
    error Full();
    error NotProber();
    error Leaving();
    error StillAssignable();
    error BondTransferFailed();
    error NotAssigned();
    error OutsideWindow();
    error CommitmentMismatch();
    error AlreadyRevealed();
    error NotNext(uint64 expected);
    error TooEarly();
    error NotReady();

    constructor(ProviderBook providers, Params memory params, bytes32 bootstrapSeed) {
        if (
            params.commitWindow >= params.revealEnd || params.revealEnd > params.epochSeconds || params.minReveals == 0
                || params.probersPerProvider < params.minReveals || params.probersPerProvider % 2 == 0
                // a median latency of 0 would then divide by zero, and no later epoch could close
                || params.latencyRef == 0
        ) revert InvalidParams();
        PROVIDERS = providers;
        EPOCH_SECONDS = params.epochSeconds;
        COMMIT_WINDOW = params.commitWindow;
        REVEAL_END = params.revealEnd;
        PROBERS_PER_PROVIDER = params.probersPerProvider;
        MIN_REVEALS = params.minReveals;
        FLOOR = params.floor;
        LATENCY_REF = params.latencyRef;
        LATENCY_TOLERANCE = params.latencyTolerance;
        AVAILABILITY_TOLERANCE = params.availabilityTolerance;
        minProberBond = params.minBond;
        SLASH_AMOUNT = params.slashAmount;

        uint64 genesis = uint64(block.timestamp / params.epochSeconds);
        lastClosed = genesis - 1;
        _seeds[(genesis - 1) % RING] = bootstrapSeed;
        _seeds[(genesis - 2) % RING] = bootstrapSeed;
    }

    // Probers

    /// @notice Register with a bond, or add to the bond of a registered prober. A prober that is
    ///         leaving cannot return: it withdraws and registers again.
    function registerProber() external payable {
        uint256 bond = bondOf[msg.sender] + msg.value;
        if (bond < minProberBond) revert BondTooLow();
        bondOf[msg.sender] = bond;

        uint256 index = _indexOf[msg.sender];
        if (index == 0) {
            uint256 i;
            while (i < MAX_PROBERS && probers[i].account != address(0)) ++i;
            if (i == MAX_PROBERS) revert Full();
            probers[i] = Prober(msg.sender, uint32(currentEpoch()), 0, 0);
            _indexOf[msg.sender] = i + 1;
        } else if (probers[index - 1].exited != 0) {
            revert Leaving();
        }
        emit ProberRegistered(msg.sender, bond);
    }

    /// @notice Leave. The prober is still drawn for epochs less than `JOIN_DELAY` ahead, and the
    ///         bond is locked until `UNBONDING` epochs after the last of those closed.
    function exitProber() external {
        uint256 i = _indexOf[msg.sender];
        if (i == 0) revert NotProber();
        if (probers[i - 1].exited != 0) revert Leaving();
        _leave(i - 1, currentEpoch());
    }

    function withdrawBond() external {
        uint256 i = _indexOf[msg.sender];
        if (i == 0) revert NotProber();
        uint256 exited = probers[i - 1].exited;
        // the last epoch it can have been drawn for
        if (exited == 0 || lastClosed < exited + JOIN_DELAY - 1 + UNBONDING) {
            revert StillAssignable();
        }

        delete probers[i - 1];
        delete _indexOf[msg.sender];
        uint256 bond = bondOf[msg.sender];
        delete bondOf[msg.sender];
        (bool ok,) = msg.sender.call{value: bond}("");
        if (!ok) revert BondTransferFailed();
    }

    // Time

    function currentEpoch() public view returns (uint64) {
        return uint64(block.timestamp / EPOCH_SECONDS);
    }

    function commitDeadline(uint64 epoch) public view returns (uint64) {
        return epoch * EPOCH_SECONDS + COMMIT_WINDOW;
    }

    function revealDeadline(uint64 epoch) public view returns (uint64) {
        return epoch * EPOCH_SECONDS + REVEAL_END;
    }

    // Commit and reveal

    /// @param commitment `keccak256(abi.encode(prober, epoch, provider, latencyP50,
    ///        availabilityBps, schemaOk, salt))`
    function commit(uint64 epoch, address provider, bytes32 commitment) external {
        uint256 i = _assigned(epoch, provider);
        if (block.timestamp < epoch * EPOCH_SECONDS || block.timestamp >= commitDeadline(epoch)) {
            revert OutsideWindow();
        }
        // 192 bits of the commitment are kept, so that it shares a slot with the epoch
        // forge-lint: disable-next-line(unsafe-typecast)
        _commitments[epoch % RING][provider][i] = Commitment(epoch, bytes24(commitment));
        emit Committed(epoch, provider, msg.sender);
    }

    function reveal(
        uint64 epoch,
        address provider,
        uint32 latencyP50,
        uint16 availabilityBps,
        bool schemaOk,
        bytes32 salt
    ) external {
        uint256 i = _assigned(epoch, provider);
        if (block.timestamp < commitDeadline(epoch) || block.timestamp >= revealDeadline(epoch)) {
            revert OutsideWindow();
        }
        Commitment storage committed = _commitments[epoch % RING][provider][i];
        bytes32 expected =
            keccak256(abi.encode(msg.sender, epoch, provider, latencyP50, availabilityBps, schemaOk, salt));
        // forge-lint: disable-next-line(unsafe-typecast)
        if (committed.epoch != epoch || committed.hash != bytes24(expected)) {
            revert CommitmentMismatch();
        }
        Report storage report = _reports[epoch % RING][provider][i];
        if (report.epoch == epoch) revert AlreadyRevealed();
        _reports[epoch % RING][provider][i] = Report(epoch, latencyP50, availabilityBps, schemaOk);

        // The salt was fixed by the commitment, so a late revealer cannot choose its share.
        bytes16 share = bytes16(keccak256(abi.encode(msg.sender, provider, salt)));
        Randomness storage r = _randomness[epoch % RING];
        if (r.epoch != epoch) {
            _randomness[epoch % RING] = Randomness(epoch, uint64(block.number + 2), share);
        } else {
            r.shares ^= share;
        }
        emit Revealed(epoch, provider, msg.sender, latencyP50, availabilityBps, schemaOk);
    }

    // Close

    /// @notice Score `epoch`, slash, fix its seed and draw the probers of `epoch + 2`. Anyone may
    ///         call it, once the reveal window is over and in epoch order. Far behind, it also
    ///         moves `lastClosed` past the epochs that nobody was drawn for.
    function close(uint64 epoch) external {
        if (epoch != lastClosed + 1) revert NotNext(lastClosed + 1);
        if (block.timestamp < revealDeadline(epoch)) revert TooEarly();

        bytes32 seed = _seed(epoch);
        _seeds[epoch % RING] = seed;
        lastClosed = epoch;

        address[] memory providers = _drawnProviders(epoch);
        for (uint256 p; p < providers.length; ++p) {
            _score(epoch, providers[p]);
        }
        // While catching up, draws for epochs whose commit window has passed are skipped.
        if (block.timestamp < commitDeadline(epoch + 2)) _draw(epoch + 2, seed);

        emit Closed(epoch, seed);
        _skip(epoch, seed);
    }

    // Views

    /// @notice The providers `prober` has to measure in `epoch`. Reverts until epoch `e-2` closed.
    function assignedTo(uint64 epoch, address prober) external view returns (address[] memory assigned) {
        if (epoch > lastClosed + 2) revert NotReady();
        address[] memory providers = _drawnProviders(epoch);
        assigned = new address[](providers.length);
        uint256 i = _indexOf[prober];
        uint256 n;
        for (uint256 p; i != 0 && p < providers.length; ++p) {
            Assignment storage a = _assignments[epoch % RING][providers[p]];
            if (a.epoch == epoch && _has(a.probers, i - 1)) assigned[n++] = providers[p];
        }
        assembly ("memory-safe") {
            mstore(assigned, n)
        }
    }

    /// @notice The score of `provider` in a closed epoch. `known` is false if too few probers
    ///         revealed, or the epoch is no longer kept.
    function scoreOf(address provider, uint64 epoch) public view returns (uint16 score, bool known) {
        Score storage s = _scores[epoch % RING][provider];
        known = s.epoch == epoch;
        score = known ? s.value : 0;
    }

    /// @notice Whether `provider` can be routed for `intent` on the scores of `epoch`: it claimed
    ///         its listing, which holds its bond, opted in to the intent and scored at the floor.
    function eligible(address provider, string calldata intent, uint64 epoch) external view returns (bool) {
        (uint16 score, bool known) = scoreOf(provider, epoch);
        (ProviderBook.Status status,,) = PROVIDERS.providerOf(provider);
        return known && score >= FLOOR && status == ProviderBook.Status.Claimed && PROVIDERS.isMember(provider, intent);
    }

    function seedOf(uint64 epoch) external view returns (bytes32) {
        if (epoch > lastClosed || epoch + RING <= lastClosed || epoch < _resumedAt) revert NotReady();
        return _seeds[epoch % RING];
    }

    // Internal

    /// @dev Only draws can be committed to, and none reaches past `epoch + 2`. When the current
    ///      epoch is more than three ahead, `epoch + 2` was not drawn above, so if `epoch + 1` was
    ///      not either, nothing up to now needs judging. The next close is of `current - 2`, which
    ///      draws the current epoch.
    function _skip(uint64 epoch, bytes32 seed) internal {
        uint64 resume = currentEpoch() - 3;
        if (resume <= epoch || _draws[(epoch + 1) % RING].epoch == epoch + 1) return;
        lastClosed = resume;
        _resumedAt = resume;
        _seeds[resume % RING] = seed;
        emit Skipped(epoch + 1, resume);
    }

    function _drawnProviders(uint64 epoch) internal view returns (address[] memory) {
        Draw storage drawn = _draws[epoch % RING];
        return drawn.epoch == epoch ? drawn.providers : new address[](0);
    }

    function _assigned(uint64 epoch, address provider) internal view returns (uint256 prober) {
        uint256 i = _indexOf[msg.sender];
        Assignment storage a = _assignments[epoch % RING][provider];
        if (i == 0 || a.epoch != epoch || !_has(a.probers, i - 1)) revert NotAssigned();
        return i - 1;
    }

    /// @dev Neither the closer nor a late revealer chooses any input: the shares were committed and
    ///      the block is fixed by the first reveal. With no reveal, or once the block hash is gone,
    ///      the seed is predictable and `SeedDegraded` says so.
    function _seed(uint64 epoch) internal returns (bytes32) {
        Randomness storage r = _randomness[epoch % RING];
        if (r.epoch == epoch) {
            uint256 target = r.targetBlock;
            if (block.number <= target) revert TooEarly();
            bytes32 hash = _blockHash(target);
            if (hash != bytes32(0)) return keccak256(abi.encode(r.shares, hash));
        }
        emit SeedDegraded(epoch);
        return keccak256(abi.encode(_seeds[(epoch - 1) % RING], epoch));
    }

    function _blockHash(uint256 number) internal view returns (bytes32 hash) {
        hash = blockhash(number);
        if (hash == bytes32(0)) {
            (bool ok, bytes memory data) = HISTORY.staticcall(abi.encode(number));
            if (ok && data.length == 32) hash = abi.decode(data, (bytes32));
        }
    }

    function _score(uint64 epoch, address provider) internal {
        Assignment storage a = _assignments[epoch % RING][provider];
        if (a.epoch != epoch) return;

        (uint256[] memory who, Report[] memory reports) = _collect(epoch, provider, a.probers);
        if (reports.length < MIN_REVEALS) return;
        Report memory median = _medianReport(reports);

        uint256 outliers;
        uint256 agreeing = reports.length;
        for (uint256 k; k < reports.length; ++k) {
            if (_deviates(reports[k], median)) {
                outliers |= _bit(k);
                --agreeing;
            }
        }
        // Without a majority around the median, it says nothing about who is wrong.
        if (agreeing * 2 <= reports.length) return;

        // Availability, discounted by latency; nothing for answers of the wrong shape.
        uint256 score = median.schemaOk
            ? uint256(median.availabilityBps) * LATENCY_REF / (uint256(LATENCY_REF) + median.latencyP50)
            : 0;
        if (score > 10_000) score = 10_000;
        // at most 10,000
        // forge-lint: disable-next-line(unsafe-typecast)
        uint16 value = uint16(score);
        _scores[epoch % RING][provider] = Score(epoch, value);
        emit Scored(epoch, provider, value, reports.length);

        for (uint256 k; k < reports.length; ++k) {
            if (_has(outliers, k)) _slash(epoch, provider, who[k], Offence.Deviation);
        }
    }

    /// @dev The reveals of the drawn probers. One that committed and did not reveal is slashed.
    ///      One that did not commit is benched if most of the draw did: otherwise the provider may
    ///      not have been measurable. Both are settled before the seed of `epoch` can be known.
    function _collect(uint64 epoch, address provider, uint256 drawn)
        internal
        returns (uint256[] memory who, Report[] memory reports)
    {
        who = new uint256[](PROBERS_PER_PROVIDER);
        reports = new Report[](PROBERS_PER_PROVIDER);
        uint256 n;
        uint256 size;
        uint256 absent;
        uint256 missing;
        for (uint256 i; drawn >> i != 0; ++i) {
            if (!_has(drawn, i)) continue;
            ++size;
            Report memory report = _reports[epoch % RING][provider][i];
            if (report.epoch == epoch) {
                who[n] = i;
                reports[n++] = report;
            } else if (_commitments[epoch % RING][provider][i].epoch == epoch) {
                _slash(epoch, provider, i, Offence.NoReveal);
            } else {
                absent |= _bit(i);
                ++missing;
            }
        }
        if (missing * 2 < size) _bench(epoch, provider, absent);
        assembly ("memory-safe") {
            mstore(who, n)
            mstore(reports, n)
        }
    }

    /// @dev From the draw this close makes, for `BENCH` epochs.
    function _bench(uint64 epoch, address provider, uint256 absent) internal {
        uint64 until = epoch + 2 + BENCH;
        for (uint256 i; absent >> i != 0; ++i) {
            if (!_has(absent, i)) continue;
            // an epoch number is far below 2^32
            // forge-lint: disable-next-line(unsafe-typecast)
            probers[i].benched = uint32(until);
            emit Benched(epoch, provider, probers[i].account, until);
        }
    }

    /// @dev The median of each metric taken on its own.
    function _medianReport(Report[] memory reports) internal pure returns (Report memory median) {
        uint256[] memory latencies = new uint256[](reports.length);
        uint256[] memory availabilities = new uint256[](reports.length);
        uint256 schemaVotes;
        for (uint256 k; k < reports.length; ++k) {
            latencies[k] = reports[k].latencyP50;
            availabilities[k] = reports[k].availabilityBps;
            if (reports[k].schemaOk) ++schemaVotes;
        }
        median.latencyP50 = uint32(_median(latencies));
        median.availabilityBps = uint16(_median(availabilities));
        median.schemaOk = schemaVotes * 2 > reports.length;
    }

    function _deviates(Report memory report, Report memory median) internal view returns (bool) {
        uint256 latencyLimit = median.latencyP50 / 2;
        if (latencyLimit < LATENCY_TOLERANCE) latencyLimit = LATENCY_TOLERANCE;
        return _distance(report.latencyP50, median.latencyP50) > latencyLimit
            || _distance(report.availabilityBps, median.availabilityBps) > AVAILABILITY_TOLERANCE
            || report.schemaOk != median.schemaOk;
    }

    function _slash(uint64 epoch, address provider, uint256 prober, Offence offence) internal {
        address account = probers[prober].account;
        uint256 amount = bondOf[account] < SLASH_AMOUNT ? bondOf[account] : SLASH_AMOUNT;
        bondOf[account] -= amount;
        rewardPool += amount;
        emit Slashed(epoch, provider, account, amount, offence);
        // Dated to the offence, so that slashing cannot change the draw made from this epoch's seed.
        if (bondOf[account] < minProberBond && probers[prober].exited == 0) _leave(prober, epoch);
    }

    function _leave(uint256 prober, uint64 epoch) internal {
        // an epoch number is far below 2^32
        // forge-lint: disable-next-line(unsafe-typecast)
        probers[prober].exited = uint32(epoch);
        emit ProberExited(probers[prober].account);
    }

    /// @dev For each provider, a random draw without replacement among the probers settled for
    ///      `epoch`. Those in the provider's own cluster are then dropped.
    function _draw(uint64 epoch, bytes32 seed) internal {
        Candidate[] memory pool = _drawable(epoch);
        address[] memory providers = PROVIDERS.providers();
        uint256 n;
        for (uint256 k; k < providers.length; ++k) {
            address provider = providers[k];
            (, uint64 joined,) = PROVIDERS.providerOf(provider);
            if (joined + JOIN_DELAY > epoch) continue;

            uint32 drawn = _pick(pool, provider, keccak256(abi.encode(seed, epoch, provider)));
            _assignments[epoch % RING][provider] = Assignment(epoch, drawn);
            providers[n++] = provider;
            emit Assigned(epoch, provider, drawn);
        }
        assembly ("memory-safe") {
            mstore(providers, n)
        }
        _draws[epoch % RING] = Draw(epoch, providers);
    }

    function _drawable(uint64 epoch) internal view returns (Candidate[] memory pool) {
        pool = new Candidate[](MAX_PROBERS);
        uint256 size;
        for (uint256 i; i < MAX_PROBERS; ++i) {
            Prober memory p = probers[i];
            if (
                p.account == address(0) || p.joined + JOIN_DELAY > epoch || p.benched > epoch
                    || (p.exited != 0 && epoch >= p.exited + JOIN_DELAY)
            ) continue;
            pool[size++] = Candidate(i, p.account, PROVIDERS.clusterOf(p.account));
        }
        assembly ("memory-safe") {
            mstore(pool, size)
        }
    }

    /// @dev The first steps of a Fisher-Yates shuffle, an odd number of them, as a bitmap of prober
    ///      indices. The shuffle does not depend on the provider's cluster, which the provider can
    ///      still change once the seed is known.
    function _pick(Candidate[] memory pool, address provider, bytes32 random) internal view returns (uint32 drawn) {
        // the positions being shuffled, one byte for each of the MAX_PROBERS
        uint256 order = IDENTITY;
        uint256 count = pool.length < PROBERS_PER_PROVIDER ? pool.length : PROBERS_PER_PROVIDER;
        if (count != 0 && count % 2 == 0) --count;

        for (uint256 i; i < count; ++i) {
            uint256 j = i + uint256(keccak256(abi.encode(random, i))) % (pool.length - i);
            uint256 picked = (order >> (j * 8)) & 0xff;
            // move what was at `i` to `j`; position `i` is not read again
            order ^= (((order >> (i * 8)) & 0xff) ^ picked) << (j * 8);
            Candidate memory candidate = pool[picked];
            if (
                candidate.account == provider
                    || (candidate.cluster != 0 && candidate.cluster == PROVIDERS.clusterOf(provider))
            ) continue;
            // an index is below MAX_PROBERS, 32
            // forge-lint: disable-next-line(unsafe-typecast)
            drawn |= uint32(_bit(candidate.index));
        }
    }

    /// @dev The lower median. Sorts `values` in place.
    function _median(uint256[] memory values) internal pure returns (uint256) {
        for (uint256 i = 1; i < values.length; ++i) {
            uint256 value = values[i];
            uint256 j = i;
            for (; j > 0 && values[j - 1] > value; --j) {
                values[j] = values[j - 1];
            }
            values[j] = value;
        }
        return values[(values.length - 1) / 2];
    }

    function _bit(uint256 index) internal pure returns (uint256) {
        // forge-lint: disable-next-line(incorrect-shift)
        return 1 << index;
    }

    function _has(uint256 bitmap, uint256 index) internal pure returns (bool) {
        return (bitmap >> index) & 1 != 0;
    }

    function _distance(uint256 a, uint256 b) internal pure returns (uint256) {
        return a > b ? a - b : b - a;
    }
}
// forge-lint: disable-end(block-timestamp)
