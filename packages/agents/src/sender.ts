// Transactions from one account: broadcast one at a time, so no two share a nonce, and wait for
// their receipts in parallel.
import { type Hex } from "viem";

export type Receipt = { transactionHash: Hex; status: "success" | "reverted" };

/** Broadcasts alone, for a caller that looks up receipts itself. */
export function createNonceQueue(pendingNonce: () => Promise<number>) {
  let tail: Promise<unknown> = Promise.resolve();
  // One above the highest nonce broadcast here: a lagging node may not count it yet.
  let next = 0;
  return {
    send(broadcast: (nonce: number) => Promise<Hex>): Promise<Hex> {
      const sent = tail.then(async () => {
        const nonce = Math.max(await pendingNonce(), next);
        const hash = await broadcast(nonce);
        next = nonce + 1;
        return hash;
      });
      tail = sent.catch(() => {});
      return sent;
    },
    /** A transaction may have been dropped, which would leave a gap: go by the node's count again. */
    reset() {
      next = 0;
    },
  };
}

export function createSender(pendingNonce: () => Promise<number>) {
  const queue = createNonceQueue(pendingNonce);
  return async function send(
    broadcast: (nonce: number) => Promise<Hex>,
    wait: (hash: Hex) => Promise<Receipt>,
  ): Promise<Hex> {
    const hash = await queue.send(broadcast);
    let receipt: Receipt;
    try {
      receipt = await wait(hash);
    } catch (error) {
      queue.reset();
      throw error;
    }
    // A wait can follow a replacement; another transaction's success is not this one's.
    if (receipt.transactionHash !== hash) throw new Error(`${hash} was replaced by ${receipt.transactionHash}`);
    if (receipt.status !== "success") throw new Error(`${hash} reverted`);
    return hash;
  };
}
