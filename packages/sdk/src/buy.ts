// Buying a call of an intent through RouteHook (M5): one Universal Router transaction pays in ETH,
// swaps it for exactly price + fee USDC, and buys one ticket from the intent's pool with the
// buyer's signed order in hookData. The hook picks the provider; the result is read back from
// its Routed and Opened events. Everything is read live from the chain: the snapshot's price and
// fee, the pool key, USDC and the intent's name.
import {
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type WalletClient,
  bytesToHex,
  concatHex,
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  http,
  keccak256,
  labelhash,
  parseAbi,
  parseEventLogs,
  stringToHex,
  verifyTypedData,
  zeroAddress,
} from "viem";

export const hookAbi = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "struct Record { address buyer; address provider; uint40 price; uint40 fee; uint16 pool; uint32 due; uint24 window; bytes32 requestHash; }",
  "function routing(string intent) view returns (uint64 epoch, uint32 version, uint256 price, uint256 fee, address[] members, uint256[] weights, int256[] credits, uint16 inactive)",
  "function poolKey(string intent) view returns (PoolKey)",
  "function USDC() view returns (address)",
  "function ALIASES() view returns (address)",
  "function release(bytes32 id, Record r, bytes32 responseHash, bytes buyerSig, bytes providerSig)",
  "function dispute(bytes32 id, Record r)",
  "function refund(bytes32 id, Record r)",
  "event Routed(bytes32 indexed orderId, address indexed provider, uint256 price, uint32 ruleVersion, bytes32 selectionProof, uint16 inactiveMask)",
  "event Opened(bytes32 indexed orderId, Record record)",
]);

const aliasesAbi = parseAbi(["function ROOT_NODE() view returns (bytes32)"]);
export const routerAbi = parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);

/** Universal Router commands, and v4 router actions (v4-periphery `Actions`). */
const V4_SWAP = 0x10;
const SWEEP = 0x04;
const SWAP_EXACT_OUT_SINGLE = 0x08;
const SETTLE_ALL = 0x0c;
const TAKE_ALL = 0x0f;
/** `ActionConstants.MSG_SENDER`: the router's caller. */
const MSG_SENDER: Address = "0x0000000000000000000000000000000000000001";
/** The existing hookless ETH/USDC pool on Sepolia. */
const ETH_USDC_FEE = 500;
const ETH_USDC_TICK_SPACING = 10;

/** Sepolia can need far more than a bare estimate: take the node's figure and add half, as the
 *  agents do, up to what a block can hold. */
export async function paddedGas(client: PublicClient, call: Parameters<PublicClient["estimateContractGas"]>[0]) {
  const [estimate, block] = await Promise.all([client.estimateContractGas(call), client.getBlock()]);
  const gas = (estimate * 3n) / 2n;
  return gas < block.gasLimit ? gas : block.gasLimit;
}

const DOMAIN_NAME = "Ether8 RouteHook";
const DOMAIN_VERSION = "1";
export const orderTypes = {
  Order: [
    { name: "buyer", type: "address" },
    { name: "intentNode", type: "bytes32" },
    { name: "maxPrice", type: "uint256" },
    { name: "requestHash", type: "bytes32" },
    { name: "deadline", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
} as const;
export const receiptTypes = {
  Receipt: [
    { name: "orderId", type: "bytes32" },
    { name: "requestHash", type: "bytes32" },
    { name: "responseHash", type: "bytes32" },
  ],
} as const;

const poolKeyType = {
  type: "tuple",
  components: [
    { name: "currency0", type: "address" },
    { name: "currency1", type: "address" },
    { name: "fee", type: "uint24" },
    { name: "tickSpacing", type: "int24" },
    { name: "hooks", type: "address" },
  ],
} as const;
/** The deployed router's `ExactOutputSingleParams` (v4-periphery 1.0, no `minHopPriceX36`). */
const exactOutputSingle = [
  {
    type: "tuple",
    components: [
      { name: "poolKey", ...poolKeyType },
      { name: "zeroForOne", type: "bool" },
      { name: "amountOut", type: "uint128" },
      { name: "amountInMaximum", type: "uint128" },
      { name: "hookData", type: "bytes" },
    ],
  },
] as const;
const orderType = {
  type: "tuple",
  components: orderTypes.Order,
} as const;

export type Order = {
  buyer: Address;
  intentNode: Hex;
  maxPrice: bigint;
  requestHash: Hex;
  deadline: bigint;
  nonce: bigint;
};

export type Record = {
  buyer: Address;
  provider: Address;
  price: bigint;
  fee: bigint;
  pool: number;
  due: number;
  window: number;
  requestHash: Hex;
};

export type BuyParams = {
  rpcUrl: string;
  chain: Chain;
  /** The buyer: it signs the order and pays. */
  account: Account;
  hook: Address;
  universalRouter: Address;
  /** The intent's label, e.g. `swap-eth-usd`. */
  intent: string;
  /** The organic title (`best`, the default) or the sponsored one (`featured`). */
  qualifier?: Qualifier;
  /** The request the provider will serve; its hash is signed into the order. */
  request: Uint8Array | string;
  /** The most ETH to spend; what is left is swept back. */
  maxEth: bigint;
  /** Seconds the signed order stays valid. Default 300. */
  validFor?: number;
};

export type Bought = {
  orderId: Hex;
  provider: Address;
  txHash: Hex;
  /** The order's record, which settlement calls pass back. */
  record: Record;
  order: Order;
};

const toBytesHex = (request: Uint8Array | string): Hex =>
  typeof request === "string" ? stringToHex(request) : bytesToHex(request);

function randomNonce(): bigint {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return BigInt(bytesToHex(bytes));
}

export function domain(chainId: number, hook: Address) {
  return { name: DOMAIN_NAME, version: DOMAIN_VERSION, chainId, verifyingContract: hook } as const;
}

/** Which of an intent's two titles an order is for: the organic one or the sponsored one. */
export type Qualifier = "best" | "featured";

/** The pool's name for the hook: the intent, or `featured.<intent>` for the sponsored pool. */
export const poolIntent = (intent: string, qualifier: Qualifier = "best"): string => {
  // a caller in plain JavaScript can pass anything: refuse before an order is signed for it
  if (qualifier !== "best" && qualifier !== "featured") throw new Error("the qualifier must be best or featured");
  return qualifier === "featured" ? `featured.${intent}` : intent;
};

/** The node of `<qualifier>.<intent>` under the hook's root, label by label, which orders name. */
export async function intentNode(
  client: PublicClient,
  hook: Address,
  intent: string,
  qualifier: Qualifier = "best",
): Promise<Hex> {
  poolIntent(intent, qualifier);
  const aliases = await client.readContract({ address: hook, abi: hookAbi, functionName: "ALIASES" });
  const root = await client.readContract({ address: aliases, abi: aliasesAbi, functionName: "ROOT_NODE" });
  const node = keccak256(concatHex([root, labelhash(intent)]));
  return keccak256(concatHex([node, labelhash(qualifier)]));
}

/** What a buyer needs before it signs: the order, with everything the purchase is made of. */
export type PrepareParams = {
  hook: Address;
  intent: string;
  qualifier?: Qualifier;
  /** The wallet that signs the order and pays. */
  buyer: Address;
  request: Uint8Array | string;
  /** The most ETH to spend; what is left is swept back. */
  maxEth: bigint;
  /** Seconds the signed order stays valid. Default 300. */
  validFor?: number;
  /** For a test; by default 256 random bits. */
  nonce?: bigint;
};

export type Prepared = {
  chainId: number;
  hook: Address;
  intent: string;
  qualifier: Qualifier;
  /** The pool's name for the hook: the intent, or `featured.<intent>`. */
  pool: string;
  order: Order;
  /** The request as bytes, which travels in `hookData` beside the signature. */
  request: Hex;
  price: bigint;
  fee: bigint;
  /** USDC the hook takes: price plus fee. */
  paid: bigint;
  usdc: Address;
  ticket: Address;
  usdcFirst: boolean;
  poolKey: { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address };
  maxEth: bigint;
  epoch: bigint;
};

/** Read what a purchase of one call of `intent` is made of, and build the order a buyer signs. Signs and sends nothing. */
export async function prepareOrder(client: PublicClient, chainId: number, params: PrepareParams): Promise<Prepared> {
  const { hook, intent } = params;
  const qualifier = params.qualifier ?? "best";
  const pool = poolIntent(intent, qualifier);

  const [routing, key, usdc, node, block] = await Promise.all([
    client.readContract({ address: hook, abi: hookAbi, functionName: "routing", args: [pool] }),
    client.readContract({ address: hook, abi: hookAbi, functionName: "poolKey", args: [pool] }),
    client.readContract({ address: hook, abi: hookAbi, functionName: "USDC" }),
    intentNode(client, hook, intent, qualifier),
    client.getBlock(),
  ]);
  const [epoch, , price, fee] = routing;
  if (epoch === 0n) throw new Error(`no routing snapshot for ${pool} yet`);

  const request = toBytesHex(params.request);
  const order: Order = {
    buyer: params.buyer,
    intentNode: node,
    maxPrice: price,
    requestHash: keccak256(request),
    deadline: block.timestamp + BigInt(params.validFor ?? 300),
    nonce: params.nonce ?? randomNonce(),
  };
  const usdcFirst = key.currency0.toLowerCase() === usdc.toLowerCase();
  return {
    chainId,
    hook,
    intent,
    qualifier,
    pool,
    order,
    request,
    price,
    fee,
    paid: price + fee,
    usdc,
    ticket: usdcFirst ? key.currency1 : key.currency0,
    usdcFirst,
    poolKey: { ...key },
    maxEth: params.maxEth,
    epoch,
  };
}

/** The typed data the buyer signs for `order` (EIP-712, the hook's domain). */
export function orderTypedData(chainId: number, hook: Address, order: Order) {
  return { domain: domain(chainId, hook), types: orderTypes, primaryType: "Order", message: order } as const;
}

/** The Universal Router call that pays in ETH, swaps for `paid` USDC and buys one ticket with the signed order. */
export function routerCall(prepared: Prepared, signature: Hex) {
  const { order, request, paid, usdc, ticket, usdcFirst, poolKey: key, maxEth } = prepared;
  const hookData = encodeAbiParameters([orderType, { type: "bytes" }, { type: "bytes" }], [order, signature, request]);
  const ethUsdc = {
    currency0: zeroAddress,
    currency1: usdc,
    fee: ETH_USDC_FEE,
    tickSpacing: ETH_USDC_TICK_SPACING,
    hooks: zeroAddress,
  };
  const actions = concatHex(
    [SWAP_EXACT_OUT_SINGLE, SWAP_EXACT_OUT_SINGLE, SETTLE_ALL, TAKE_ALL].map((a) => `0x${a.toString(16).padStart(2, "0")}` as Hex),
  );
  const swapParams = [
    encodeAbiParameters(exactOutputSingle, [
      { poolKey: ethUsdc, zeroForOne: true, amountOut: paid, amountInMaximum: maxEth, hookData: "0x" },
    ]),
    encodeAbiParameters(exactOutputSingle, [
      { poolKey: key, zeroForOne: usdcFirst, amountOut: 1n, amountInMaximum: paid, hookData },
    ]),
    encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [zeroAddress, maxEth]),
    encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [ticket, 1n]),
  ];
  const inputs = [
    encodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], [actions, swapParams]),
    encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint256" }], [zeroAddress, MSG_SENDER, 0n]),
  ];
  const commands = concatHex([`0x${V4_SWAP.toString(16)}`, `0x0${SWEEP.toString(16)}`] as Hex[]);
  return { commands, inputs, deadline: order.deadline };
}

/** Buy one call of `intent`, paid in ETH, in one Universal Router transaction. */
export async function buy(params: BuyParams): Promise<Bought> {
  const transport = http(params.rpcUrl);
  const client = createPublicClient({ chain: params.chain, transport }) as PublicClient;
  const wallet = createWalletClient({ account: params.account, chain: params.chain, transport });
  const { hook } = params;

  const prepared = await prepareOrder(client, params.chain.id, { ...params, buyer: params.account.address });
  const { order } = prepared;
  const signature = await wallet.signTypedData({ account: params.account, ...orderTypedData(prepared.chainId, hook, order) });
  const { commands, inputs } = routerCall(prepared, signature);

  // the node estimates gas, padded; never a local estimate (TEAM.md)
  const call = {
    account: params.account,
    address: params.universalRouter,
    abi: routerAbi,
    functionName: "execute",
    args: [commands, inputs, order.deadline],
    value: params.maxEth,
  } as const;
  const gas = await paddedGas(client, call as never);
  const txHash = await wallet.writeContract({ ...call, chain: params.chain, gas });
  const receipt = await client.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== "success") throw new Error(`purchase reverted: ${txHash}`);

  const logs = parseEventLogs({ abi: hookAbi, logs: receipt.logs.filter((l) => l.address.toLowerCase() === hook.toLowerCase()) });
  const routed = logs.find((l) => l.eventName === "Routed");
  const opened = logs.find((l) => l.eventName === "Opened");
  if (!routed || routed.eventName !== "Routed" || !opened || opened.eventName !== "Opened") {
    throw new Error(`no Routed or Opened event in ${txHash}`);
  }
  const r = opened.args.record;
  const record: Record = { ...r, price: BigInt(r.price), fee: BigInt(r.fee) };
  return { orderId: routed.args.orderId, provider: routed.args.provider, txHash, record, order };
}

export type SettleParams = {
  rpcUrl: string;
  chain: Chain;
  account: Account;
  hook: Address;
  orderId: Hex;
  record: Record;
};

/** The typed data a buyer or a provider signs for a receipt of an order (EIP-712, the hook's domain). */
export function receiptTypedData(chainId: number, hook: Address, orderId: Hex, requestHash: Hex, responseHash: Hex) {
  return {
    domain: domain(chainId, hook),
    types: receiptTypes,
    primaryType: "Receipt",
    message: { orderId, requestHash, responseHash },
  } as const;
}

/** The buyer's (or provider's) signature on a receipt for an order. */
export async function signReceipt(
  params: Omit<SettleParams, "rpcUrl"> & { responseHash: Hex },
): Promise<Hex> {
  const wallet = createWalletClient({ account: params.account, chain: params.chain, transport: http("http://unused") });
  return wallet.signTypedData({
    account: params.account,
    domain: domain(params.chain.id, params.hook),
    types: receiptTypes,
    primaryType: "Receipt",
    message: { orderId: params.orderId, requestHash: params.record.requestHash, responseHash: params.responseHash },
  });
}

export type FetchParams = {
  /** The provider's `agent-endpoint[mcp]`. */
  endpoint: string;
  chain: Chain;
  hook: Address;
  orderId: Hex;
  record: Record;
  /** How long to keep asking while the provider says it is too early. Default 90 s. */
  waitMs?: number;
};

export type Fetched = {
  /** The provider's answer, byte for byte as it was hashed. */
  response: string;
  responseHash: Hex;
  providerSignature: Hex;
};

const MAX_DELIVERY_BYTES = 64 * 1024;
const ASK_AGAIN_MS = 6_000;

/** The URL under which a provider serves a routed order, next to its endpoint. */
export function orderUrl(endpoint: string, orderId: Hex): string {
  if (!endpoint.endsWith("/mcp")) throw new Error("the endpoint does not end in /mcp");
  const { protocol, hostname } = new URL(endpoint);
  // a provider's answer is only as good as the wire it came over; plain http is for this machine
  if (protocol !== "https:" && !(protocol === "http:" && (hostname === "127.0.0.1" || hostname === "localhost"))) {
    throw new Error("the endpoint must be https");
  }
  return `${endpoint.slice(0, -"/mcp".length)}/orders/${orderId.toLowerCase()}`;
}

/** Ask the provider for an order's answer, and return it only if the provider's signature is over
 *  exactly these bytes, this order and the request it was opened with. */
export async function fetchDelivery(params: FetchParams): Promise<Fetched> {
  const url = orderUrl(params.endpoint, params.orderId);
  const deadline = Date.now() + (params.waitMs ?? 90_000);
  for (;;) {
    // the provider chooses where this goes: no redirects, and a bounded wait and answer
    const reply = await fetch(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000) });
    const text = await boundedText(reply, MAX_DELIVERY_BYTES);
    if (reply.ok) {
      const { response, providerSignature } = JSON.parse(text) as Fetched;
      if (typeof response !== "string") throw new Error("the provider sent no response");
      const responseHash = keccak256(stringToHex(response));
      const signed = await verifyTypedData({
        address: params.record.provider,
        domain: domain(params.chain.id, params.hook),
        types: receiptTypes,
        primaryType: "Receipt",
        message: { orderId: params.orderId, requestHash: params.record.requestHash, responseHash },
        signature: providerSignature,
      });
      if (!signed) throw new Error("the provider's signature does not match its response");
      return { response, responseHash, providerSignature };
    }
    if ((reply.status !== 425 && reply.status !== 502) || Date.now() + ASK_AGAIN_MS > deadline) {
      throw new Error(`the provider answered ${reply.status}: ${text.slice(0, 200)}`);
    }
    await new Promise((done) => setTimeout(done, ASK_AGAIN_MS));
  }
}

async function boundedText(reply: Response, limit: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  // A reader loop, not for-await: browser typings give ReadableStream no async iterator.
  const reader = reply.body?.getReader();
  for (let r = await reader?.read(); reader && r && !r.done; r = await reader.read()) {
    size += r.value.length;
    if (size > limit) {
      await reader.cancel();
      throw new Error("the provider's answer is too large");
    }
    chunks.push(r.value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Co-sign the provider's receipt and release payment to the provider. */
export async function release(
  params: SettleParams & { responseHash: Hex; providerSignature: Hex },
): Promise<Hex> {
  const buyerSig = await signReceipt(params);
  return send(params, "release", [params.orderId, toTuple(params.record), params.responseHash, buyerSig, params.providerSignature]);
}

/** Contest a delivery. If no co-signed receipt follows within the window, the price is burned. */
export async function dispute(params: SettleParams): Promise<Hex> {
  return send(params, "dispute", [params.orderId, toTuple(params.record)]);
}

/** Take price and fee back for an order not delivered in time. Anyone may send it; the refund is
 *  owed to the buyer and withdrawn from the hook. */
export async function refund(params: SettleParams): Promise<Hex> {
  return send(params, "refund", [params.orderId, toTuple(params.record)]);
}

/** viem encodes `uint40` from a number. */
export function toTuple(r: Record) {
  return { ...r, price: Number(r.price), fee: Number(r.fee) };
}

async function send(
  params: SettleParams,
  functionName: "release" | "dispute" | "refund",
  args: readonly unknown[],
): Promise<Hex> {
  const transport = http(params.rpcUrl);
  const client = createPublicClient({ chain: params.chain, transport }) as PublicClient;
  const wallet: WalletClient = createWalletClient({ account: params.account, chain: params.chain, transport });
  const call = { account: params.account, address: params.hook, abi: hookAbi, functionName, args } as never;
  const gas = await paddedGas(client, call);
  const hash = await wallet.writeContract({ ...(call as object), chain: params.chain, gas } as never);
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${functionName} reverted: ${hash}`);
  return hash;
}
