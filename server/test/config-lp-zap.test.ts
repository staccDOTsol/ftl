import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lpZapProgramId, LP_ZAP_1BP_PROGRAM_ID, LP_ZAP_10BP_PROGRAM_ID } from '../src/config.ts'

test('LP zap program id defaults to the 1 bp program and refuses the 10 bp one', () => {
  assert.equal(lpZapProgramId(undefined), LP_ZAP_1BP_PROGRAM_ID)
  assert.equal(lpZapProgramId('  '), LP_ZAP_1BP_PROGRAM_ID)
  assert.equal(lpZapProgramId(LP_ZAP_1BP_PROGRAM_ID), LP_ZAP_1BP_PROGRAM_ID)
  assert.throws(() => lpZapProgramId(LP_ZAP_10BP_PROGRAM_ID), /10 bp/)
  assert.throws(() => lpZapProgramId('not-base58!'), /base58/)
})
