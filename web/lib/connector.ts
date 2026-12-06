// The auction page's link to the agent connector (packages/connector): the eligibility check and the
// calldata for a bid, an exit or a claim. The connector reads the chain and encodes; the visitor's
// wallet signs and sends each step; the site never holds a key.
// shortcut: the connector is not mounted in this site yet, so every call here throws
// ConnectorMissing and the page says so. Mounting it replaces only the bodies below.
import type { Address, Hex } from "viem";

export type Step = { to: Address; data: Hex; value: bigint };
export type Check = { check: string; ok: boolean; reason: string };

export type BidInput = {
  intent: string;
  /** The wallet that sends the bid and pays. */
  bidder: Address;
  /** The provider the bid is for: it owns the bid and receives the units. */
  owner: Address;
  /** USDC base units. */
  amount: string;
  /** USDC per whole unit, as typed; the connector snaps it down to a tick. */
  maxPrice: string;
};

export class ConnectorMissing extends Error {
  constructor() {
    super("connector not mounted yet");
  }
}

/** check_eligibility: the hook's checks for this bidder, one by one, and a dry run. */
export async function checkEligibility(input: { intent: string; provider: Address; bidder: Address; amount?: string }): Promise<Check[]> {
  void input;
  throw new ConnectorMissing();
}

/** prepare_bid: the approvals that are missing, then submitBid, in order. */
export async function prepareBid(input: BidInput): Promise<Step[]> {
  void input;
  throw new ConnectorMissing();
}

/** prepare_exit_and_claim: exit a bid, or claim its units, with the hints the auction needs. */
export async function prepareExitAndClaim(input: { intent: string; owner: Address; bidId: string }): Promise<Step[]> {
  void input;
  throw new ConnectorMissing();
}
