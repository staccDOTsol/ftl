import { Linking, StyleSheet, View } from 'react-native'
import { C } from '@/theme'
import { short } from '@/lib/format'
import { COMPOSER_SOURCE_URL, composerHopFees, type SolanaQuote } from '@/lib/solana-trade'
import { Press, Txt } from './ui'

type Props = {
  quote: SolanaQuote
  label: (mint: string) => string
  amountOf: (mint: string, atomic: string) => string | null
  acknowledged: boolean
  onAcknowledge: () => void
}

const account = (address: string) => `https://solscan.io/account/${address}`

export default function ComposerRouteNotice({ quote, label, amountOf, acknowledged, onAcknowledge }: Props) {
  const fees = composerHopFees(quote)
  const program = quote.composerProgramId, recipient = quote.composerFeeRecipient
  return <View style={st.box} accessibilityRole="summary" accessibilityLabel="Composed route disclosure">
    <View style={st.links}>
      <Txt v="label" color={C.accent}>1-TX LP-ZAP · {quote.hops} HOPS</Txt>
      {program ? <Press onPress={() => void Linking.openURL(account(program))} accessibilityRole="link"><Txt v="monoSmall" color={C.accent}>{short(program, 4)} ↗</Txt></Press> : null}
      <Press onPress={() => void Linking.openURL(COMPOSER_SOURCE_URL)} accessibilityRole="link"><Txt v="monoSmall" color={C.accent}>Source ↗</Txt></Press>
    </View>
    <Txt v="monoSmall" color={C.text}>
      {quote.composerFeeBps !== undefined ? `${quote.composerFeeBps} bp` : 'Fee'} / hop in kind{recipient ? ` → ${short(recipient, 4)}` : ''} · net estimate · atomic min-out guard
    </Txt>
    {fees ? <Txt v="monoSmall">{fees.map((fee, i) => `H${i + 1}: ${amountOf(fee.mint, fee.amount) ?? fee.amount} ${label(fee.mint)}`).join(' · ')}</Txt> : null}
    <Press onPress={acknowledged ? undefined : onAcknowledge} disabled={acknowledged} accessibilityRole="checkbox" accessibilityState={{ checked: acknowledged }}
      style={({ hovered }) => [st.ack, acknowledged && st.ackDone, hovered && !acknowledged && { opacity: 0.85 }]}>
      <View style={[st.tick, acknowledged && st.tickDone]}>{acknowledged ? <Txt v="monoSmall" color={C.bg}>✓</Txt> : null}</View>
      <Txt v="small" color={C.text} style={{ flex: 1 }}>Acknowledge 1-tx lp-zap composer & fee</Txt>
    </Press>
  </View>
}

const st = StyleSheet.create({
  box: { gap: 6, padding: 10, borderRadius: 10, borderWidth: 1, borderColor: C.accent + '44', backgroundColor: C.accentDim },
  links: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 },
  ack: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 2, padding: 8, borderRadius: 8, borderWidth: 1, borderColor: C.line },
  ackDone: { borderColor: C.accent + '66' },
  tick: { width: 16, height: 16, borderRadius: 4, borderWidth: 1, borderColor: C.muted, alignItems: 'center', justifyContent: 'center' },
  tickDone: { backgroundColor: C.accent, borderColor: C.accent },
})
