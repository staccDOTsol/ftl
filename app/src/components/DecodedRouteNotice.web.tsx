import { Linking, StyleSheet, View } from 'react-native'
import { C } from '@/theme'
import { short } from '@/lib/format'
import { DECODED_PROGRAM_SOURCE, type SolanaQuote } from '@/lib/solana-trade'
import { Press, Txt } from './ui'

type Props = {
  quote: SolanaQuote
  acknowledged: boolean
  onAcknowledge: () => void
}

const account = (address: string) => `https://solscan.io/account/${address}`

export default function DecodedRouteNotice({ quote, acknowledged, onAcknowledge }: Props) {
  const program = quote.decodedProgramId
  return <View style={st.box} accessibilityRole="summary" accessibilityLabel="Decoded route disclosure">
    <View style={st.links}>
      <Txt v="label" color={C.violet}>DECODED ROUTE</Txt>
      {program ? <Press onPress={() => void Linking.openURL(account(program))} accessibilityRole="link"><Txt v="monoSmall" color={C.accent}>{quote.decodedProgramName ?? short(program, 4)} ↗</Txt></Press> : null}
      <Press onPress={() => void Linking.openURL(DECODED_PROGRAM_SOURCE)} accessibilityRole="link"><Txt v="monoSmall" color={C.accent}>Programs ↗</Txt></Press>
    </View>
    <Txt v="monoSmall" color={C.text}>Third-party observed program · simulated pre-sign · min-out checked</Txt>
    <Press onPress={acknowledged ? undefined : onAcknowledge} disabled={acknowledged} accessibilityRole="checkbox" accessibilityState={{ checked: acknowledged }}
      style={({ hovered }) => [st.ack, acknowledged && st.ackDone, hovered && !acknowledged && { opacity: 0.85 }]}>
      <View style={[st.tick, acknowledged && st.tickDone]}>{acknowledged ? <Txt v="monoSmall" color={C.bg}>✓</Txt> : null}</View>
      <Txt v="small" color={C.text} style={{ flex: 1 }}>Acknowledge FTL learned program replay</Txt>
    </Press>
  </View>
}

const st = StyleSheet.create({
  box: { gap: 6, padding: 10, borderRadius: 10, borderWidth: 1, borderColor: C.violet + '44', backgroundColor: C.bg },
  links: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 },
  ack: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 2, padding: 8, borderRadius: 8, borderWidth: 1, borderColor: C.line },
  ackDone: { borderColor: C.violet + '66' },
  tick: { width: 16, height: 16, borderRadius: 4, borderWidth: 1, borderColor: C.muted, alignItems: 'center', justifyContent: 'center' },
  tickDone: { backgroundColor: C.violet, borderColor: C.violet },
})
