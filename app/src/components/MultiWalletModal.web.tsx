// Compact, zero-bias Solana Multi-Wallet Modal (Wallet Standard + injected).
// Lists every installed wallet neutrally, persists choice in localStorage
// (holosol_sol_wallet), and offers neutral install/Blink options if 0 detected.
import { useEffect } from 'react'
import { shortMint } from '@/lib/solana-trade'
import {
  getNeutralInstallOptions,
  type DiscoveredSolanaWallet,
} from '@/lib/pulse-beacon'

type Props = {
  open: boolean
  wallets: DiscoveredSolanaWallet[]
  activeWalletName?: string | null
  activePubkey?: string | null
  onSelect: (wallet: DiscoveredSolanaWallet) => void
  onDisconnect?: () => void
  onClose: () => void
}

export default function MultiWalletModal({
  open,
  wallets,
  activeWalletName,
  activePubkey,
  onSelect,
  onDisconnect,
  onClose,
}: Props) {
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null
  const installOptions = getNeutralInstallOptions()

  return (
    <div
      className="lq-mw-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Choose Solana wallet"
      data-multi-wallet-modal="true"
      onClick={onClose}
    >
      <div className="lq-mw-card" onClick={e => e.stopPropagation()}>
        <div className="lq-mw-head">
          <div>
            <span className="lq-mw-eyebrow">WALLET STANDARD · SOLANA</span>
            <h3>{wallets.length ? 'Select wallet' : 'Connect a Solana wallet'}</h3>
          </div>
          <button
            type="button"
            className="lq-mw-close"
            onClick={onClose}
            aria-label="Close wallet modal"
          >
            ✕
          </button>
        </div>

        {activePubkey ? (
          <div className="lq-mw-active">
            <span>
              <strong>{activeWalletName || 'Connected'}</strong> · {shortMint(activePubkey)}
            </span>
            {onDisconnect ? (
              <button type="button" className="lq-mw-disconnect" onClick={onDisconnect}>
                Disconnect
              </button>
            ) : null}
          </div>
        ) : null}

        {wallets.length > 0 ? (
          <div className="lq-mw-list" data-multi-wallet-list="detected">
            {wallets.map(wallet => {
              const isSelected = activeWalletName === wallet.name
              return (
                <button
                  key={wallet.id}
                  type="button"
                  className={`lq-mw-option${isSelected ? ' is-active' : ''}`}
                  data-wallet-name={wallet.name}
                  onClick={() => onSelect(wallet)}
                >
                  <span className="lq-mw-icon" aria-hidden="true">
                    {wallet.icon ? (
                      <img src={wallet.icon} alt="" width={24} height={24} />
                    ) : (
                      wallet.name.slice(0, 2).toUpperCase()
                    )}
                  </span>
                  <span className="lq-mw-name">{wallet.name}</span>
                  <span className="lq-mw-tag">
                    {isSelected ? 'Active' : wallet.source === 'standard' ? 'Standard' : 'Detected'}
                  </span>
                </button>
              )
            })}
          </div>
        ) : (
          <div className="lq-mw-list" data-multi-wallet-list="install">
            {installOptions.map(opt => (
              <a
                key={opt.id}
                href={opt.href}
                target="_blank"
                rel="noopener noreferrer"
                className="lq-mw-option"
                data-wallet-install={opt.id}
              >
                <span className="lq-mw-icon" aria-hidden="true">
                  {opt.name.slice(0, 2).toUpperCase()}
                </span>
                <span className="lq-mw-name">{opt.name}</span>
                <span className="lq-mw-tag">{opt.tag} ↗</span>
              </a>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
