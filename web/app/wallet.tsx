"use client";

// Sign in: injected browser wallets found through EIP-6963 (each wallet announces itself; the page
// asks them to), connected with eth_requestAccounts. The account lives in React context for the
// pages that build transactions (the auction); search never needs it. The site holds no key: a
// wallet client only forwards requests to the wallet, which signs.
// shortcut: injected wallets only, WalletConnect needs a project id
import {
  type ReactNode,
  createContext,
  use,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { type Address, type EIP1193Provider, type WalletClient, createWalletClient, custom, getAddress, numberToHex } from "viem";
import { sepolia } from "viem/chains";

type WalletInfo = { uuid: string; name: string; icon: string; rdns: string };
type Announced = { info: WalletInfo; provider: EIP1193Provider };

type WalletState = {
  wallets: Announced[];
  /** Null until a wallet is connected. */
  account: Address | null;
  chainId: number | null;
  onSepolia: boolean;
  /** A viem wallet client on Sepolia for the connected wallet; null when not connected. */
  client: WalletClient | null;
  error: string | null;
  connect: (wallet: Announced) => Promise<void>;
  disconnect: () => void;
  switchToSepolia: () => Promise<void>;
};

const WalletContext = createContext<WalletState | null>(null);
const REMEMBER = "ether8.wallet"; // the rdns of the last wallet, to reconnect without a prompt

export function useWallet(): WalletState {
  const state = use(WalletContext);
  if (!state) throw new Error("useWallet outside WalletProvider");
  return state;
}

const describe = (error: unknown) => {
  const e = error as { code?: number; shortMessage?: string; message?: string };
  if (e?.code === 4001) return "The request was declined in the wallet.";
  if (e?.code === -32002) return "The wallet already has a request open; finish it there.";
  return (e?.shortMessage ?? e?.message ?? "The wallet did not answer.").split("\n")[0].slice(0, 160);
};

export function WalletProvider({ children }: { children: ReactNode }) {
  const [wallets, setWallets] = useState<Announced[]>([]);
  const [active, setActive] = useState<Announced | null>(null);
  const [account, setAccount] = useState<Address | null>(null);
  const [chainId, setChainId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onAnnounce = (event: Event) => {
      const detail = (event as CustomEvent<Announced>).detail;
      if (!detail?.info?.uuid || typeof detail.provider?.request !== "function") return;
      setWallets((list) => (list.some((w) => w.info.uuid === detail.info.uuid) ? list : [...list, detail]));
    };
    window.addEventListener("eip6963:announceProvider", onAnnounce);
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    return () => window.removeEventListener("eip6963:announceProvider", onAnnounce);
  }, []);

  const attach = useCallback(async (wallet: Announced, accounts: readonly string[]) => {
    if (!accounts.length) return;
    const id = (await wallet.provider.request({ method: "eth_chainId" })) as string;
    setActive(wallet);
    setAccount(getAddress(accounts[0]));
    setChainId(Number(id));
    setError(null);
    localStorage.setItem(REMEMBER, wallet.info.rdns);
  }, []);

  // A wallet used before is reconnected silently (eth_accounts never prompts).
  useEffect(() => {
    if (active) return;
    const rdns = localStorage.getItem(REMEMBER);
    const wallet = rdns ? wallets.find((w) => w.info.rdns === rdns) : undefined;
    if (!wallet) return;
    wallet.provider
      .request({ method: "eth_accounts" })
      .then((accounts) => attach(wallet, accounts as string[]))
      .catch(() => {});
  }, [wallets, active, attach]);

  // Follow the wallet: a changed account or chain, or a disconnect from its side.
  useEffect(() => {
    if (!active) return;
    const provider = active.provider;
    const onAccounts = (accounts: string[]) => {
      if (accounts.length) setAccount(getAddress(accounts[0]));
      else {
        setActive(null);
        setAccount(null);
      }
    };
    const onChain = (id: string) => setChainId(Number(id));
    provider.on("accountsChanged", onAccounts as never);
    provider.on("chainChanged", onChain as never);
    return () => {
      provider.removeListener("accountsChanged", onAccounts as never);
      provider.removeListener("chainChanged", onChain as never);
    };
  }, [active]);

  const connect = useCallback(
    async (wallet: Announced) => {
      setError(null);
      try {
        const accounts = (await wallet.provider.request({ method: "eth_requestAccounts" })) as string[];
        await attach(wallet, accounts);
      } catch (e) {
        setError(describe(e));
      }
    },
    [attach],
  );

  const disconnect = useCallback(() => {
    // The site forgets the account; the wallet keeps its own permission until revoked there.
    localStorage.removeItem(REMEMBER);
    setActive(null);
    setAccount(null);
    setChainId(null);
    setError(null);
  }, []);

  const switchToSepolia = useCallback(async () => {
    if (!active) return;
    setError(null);
    const hex = numberToHex(sepolia.id);
    try {
      await active.provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
    } catch (e) {
      if ((e as { code?: number }).code !== 4902) return setError(describe(e));
      try {
        await active.provider.request({
          method: "wallet_addEthereumChain",
          params: [
            {
              chainId: hex,
              chainName: sepolia.name,
              nativeCurrency: sepolia.nativeCurrency,
              rpcUrls: [...sepolia.rpcUrls.default.http],
              blockExplorerUrls: [sepolia.blockExplorers.default.url],
            },
          ],
        });
      } catch (e2) {
        setError(describe(e2));
      }
    }
  }, [active]);

  const client = useMemo(
    () => (active && account ? createWalletClient({ account, chain: sepolia, transport: custom(active.provider) }) : null),
    [active, account],
  );

  const value = useMemo<WalletState>(
    () => ({ wallets, account, chainId, onSepolia: chainId === sepolia.id, client, error, connect, disconnect, switchToSepolia }),
    [wallets, account, chainId, client, error, connect, disconnect, switchToSepolia],
  );
  return <WalletContext value={value}>{children}</WalletContext>;
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const noop = () => () => {};

/** The Sign in button and its small panel: found wallets, or the account, its chain and Disconnect. */
export function SignIn() {
  const { wallets, account, onSepolia, error, connect, disconnect, switchToSepolia } = useWallet();
  const hydrated = useSyncExternalStore(noop, () => true, () => false);
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        button.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="signin" ref={root}>
      <button
        ref={button}
        type="button"
        className={account ? "pill-button signed" : "pill-button"}
        aria-expanded={open}
        aria-controls={panelId}
        disabled={!hydrated}
        title={hydrated ? undefined : "Signing in needs JavaScript and a browser wallet"}
        onClick={() => setOpen((o) => !o)}
      >
        {account ? (
          <>
            {!onSepolia ? <span className="dot-warn" aria-hidden="true" /> : null}
            <span className="mono">{short(account)}</span>
            <span className="sr-only">{onSepolia ? ", signed in on Sepolia" : ", signed in on another network"}</span>
          </>
        ) : (
          "Sign in"
        )}
      </button>
      {open ? (
        <div id={panelId} className="signin-panel" role="group" aria-label={account ? "Wallet" : "Choose a wallet"}>
          {account ? (
            <>
              <p className="signin-account mono" title={account}>
                {short(account)}
              </p>
              {onSepolia ? (
                <p className="signin-note">Connected on Sepolia.</p>
              ) : (
                <>
                  <p className="signin-note">This wallet is on another network. Ether8 runs on Sepolia only.</p>
                  <button type="button" className="signin-item" onClick={switchToSepolia}>
                    Switch to Sepolia
                  </button>
                </>
              )}
              <button
                type="button"
                className="signin-item"
                onClick={() => {
                  disconnect();
                  setOpen(false);
                  button.current?.focus();
                }}
              >
                Disconnect
              </button>
            </>
          ) : wallets.length ? (
            <>
              <p className="signin-note">Only needed to bid in the auction. Search works without it.</p>
              <ul className="signin-list">
                {wallets.map((w) => (
                  <li key={w.info.uuid}>
                    <button type="button" className="signin-item" onClick={() => connect(w)}>
                      {/* EIP-6963 icons are data URIs; an <img> cannot run script from one. next/image cannot load them. */}
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      {w.info.icon.startsWith("data:image/") ? <img src={w.info.icon} alt="" width={20} height={20} /> : null}
                      {w.info.name}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p className="signin-note">No browser wallet found. Install one such as MetaMask or Rabby, then reload.</p>
          )}
          {error ? (
            <p className="signin-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
