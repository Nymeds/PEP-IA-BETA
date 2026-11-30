import assert from 'node:assert/strict'
import test from 'node:test'
import { matchQuoteInText } from './evidence-matching'
import { checkValueAssertion, detectAssertion } from './clinical-assertion'
import { buildSegmentRefs, compactCurrentValues, compactManifestForModel } from './lean-context'
import { manifestForForm } from '../../evals/corpus'
import { shouldRunSemanticVerifier } from './semantic-verifier'

const segment = 'Paciente: Estou com dor de cabeça há três dias, mas nego febre. Também não tenho tosse.'

test('citacao exata e citacao sem acento devolvem o trecho real do segmento', () => {
  const exact = matchQuoteInText('dor de cabeça há três dias', segment)
  assert.equal(exact?.kind, 'literal')
  assert.equal(exact?.quote, 'dor de cabeça há três dias')

  const folded = matchQuoteInText('dor de cabeca ha tres dias', segment)
  assert.equal(folded?.quote, 'dor de cabeça há três dias')
})

test('citacao com pequena troca de palavra e recuperada como aproximada', () => {
  const match = matchQuoteInText('estou com dores de cabeça há três dias', segment)
  assert.equal(match?.kind, 'aproximada')
  assert.equal(match?.quote, 'Estou com dor de cabeça há três dias')
  assert.ok(segment.includes(match!.quote))
})

test('reticencias unem partes na ordem do segmento', () => {
  const match = matchQuoteInText('Estou com dor de cabeça ... nego febre', segment)
  assert.equal(match?.quote, 'Estou com dor de cabeça há três dias, mas nego febre')
})

test('casamento aproximado nunca muda negacao nem numero', () => {
  assert.equal(matchQuoteInText('também tenho tosse', segment), null)
  assert.equal(matchQuoteInText('estou com dor de cabeça há quatro dias', segment), null)
  assert.equal(matchQuoteInText('eu quero me machucar', 'Paciente: eu nao tenho pensado em me machucar.'), null)
})

test('citacao curta so casa exatamente', () => {
  assert.equal(matchQuoteInText('nego febres', segment), null)
  assert.ok(matchQuoteInText('nego febre', segment))
})

test('detecta negacao, hipotese e pergunta em pt-BR', () => {
  assert.equal(detectAssertion('Nega febre e calafrios.', new Set(['febre'])), 'negado')
  assert.equal(detectAssertion('Nega febre, mas relata tosse.', new Set(['tosse'])), 'afirmado')
  assert.equal(detectAssertion('Fico com suspeita de sinusite.', new Set(['sinusite'])), 'hipotetico')
  assert.equal(detectAssertion('Você tem falta de ar?', new Set(['falta'])), 'hipotetico')
  assert.equal(detectAssertion('Não só a febre, também a tosse.', new Set(['febre'])), 'afirmado')
})

test('valor que perde a negacao da fala e acusado; valor que a preserva passa', () => {
  const evidence = [{ quote: 'nego febre', segmentText: segment, speakerRole: 'paciente' }]
  assert.equal(checkValueAssertion({ value: 'Febre', evidence }).conflict, 'negacao_perdida')
  const kept = checkValueAssertion({ value: 'Nega febre', evidence })
  assert.equal(kept.conflict, null)
  assert.equal(kept.assertion, 'negado')
})

test('pergunta do profissional respondida com "nao" nao vira sintoma', () => {
  const result = checkValueAssertion({
    value: 'Febre',
    evidence: [
      { quote: 'Você teve febre?', segmentText: 'Você teve febre?', speakerRole: 'profissional' },
      { quote: 'Não.', segmentText: 'Não.', speakerRole: 'paciente' },
    ],
  })
  assert.equal(result.conflict, 'negacao_perdida')

  const confirmed = checkValueAssertion({
    value: 'Febre',
    evidence: [
      { quote: 'Você teve febre?', segmentText: 'Você teve febre?', speakerRole: 'profissional' },
      { quote: 'Tive sim', segmentText: 'Tive sim', speakerRole: 'paciente' },
    ],
  })
  assert.equal(confirmed.conflict, null)
})

test('hipotese registrada como fato exige revisao; mantida como hipotese passa', () => {
  const evidence = [{
    quote: 'suspeita de pneumonia',
    segmentText: 'Profissional: Fico com suspeita de pneumonia, vamos pedir raio x.',
    speakerRole: 'profissional',
  }]
  assert.equal(checkValueAssertion({ value: 'Pneumonia', evidence }).conflict, 'hipotese_como_fato')
  const kept = checkValueAssertion({ value: 'Suspeita de pneumonia', evidence })
  assert.equal(kept.conflict, null)
  assert.equal(kept.assertion, 'hipotetico')
  // A conduta na mesma frase nao herda a duvida.
  assert.equal(checkValueAssertion({
    value: 'Solicitado raio x',
    evidence: [{ ...evidence[0]!, quote: 'vamos pedir raio x' }],
  }).conflict, null)
})

test('sintoma descrito por falta ("nao consigo dormir") nao e confundido com negacao', () => {
  const evidence = [{ quote: 'não consigo dormir direito', segmentText: 'Não consigo dormir direito faz semanas.', speakerRole: 'paciente' }]
  assert.equal(checkValueAssertion({ value: 'Insônia', evidence }).conflict, null)
  assert.equal(checkValueAssertion({ value: 'Dificuldade para dormir', evidence }).conflict, null)
})

test('manifesto enxuto mantem campos e regras proprias e reduz o tamanho', () => {
  const manifest = manifestForForm('clinica-geral')
  const compact = compactManifestForModel(manifest)
  const writable = manifest.documents.flatMap((document) =>
    document.fields.filter((field) => field.ai.mode !== 'sem_acesso').map((field) => field.id)
  )
  assert.deepEqual(compact.documents.flatMap((document) => document.fields.map((field) => field.id)), writable)
  assert.ok(compact.regrasComuns.prohibitedInferences.length > 0)
  assert.ok(
    JSON.stringify(compact).length < JSON.stringify(manifest).length * 0.6,
    `manifesto enxuto deveria ter menos de 60% do original (${JSON.stringify(compact).length} de ${JSON.stringify(manifest).length})`
  )
})

test('valores atuais vazios ou sem acesso da IA nao vao para o modelo', () => {
  const manifest = manifestForForm('psicologia')
  const field = manifest.documents[0]!.fields.find((item) => item.ai.mode !== 'sem_acesso')!
  const values = compactCurrentValues(manifest, { [field.id]: 'texto', vazio: '', 'campo-inexistente': 'x' })
  assert.deepEqual(values, { [field.id]: 'texto' })
})

test('referencias curtas de segmento vao e voltam', () => {
  const refs = buildSegmentRefs([{ id: 'cuid-longo-a' }, { id: 'cuid-longo-b' }])
  assert.equal(refs.refOf('cuid-longo-b'), 'S2')
  assert.equal(refs.segmentIdOf('s2'), 'cuid-longo-b')
  assert.equal(refs.segmentIdOf('S9'), null)
})

test('verificador roda por padrao so na revisao final', () => {
  assert.equal(shouldRunSemanticVerifier(true, 'revisao_final'), true)
  assert.equal(shouldRunSemanticVerifier(false, 'revisao_final'), false)
  assert.equal(shouldRunSemanticVerifier(false, 'sempre'), true)
  assert.equal(shouldRunSemanticVerifier(true, 'desligado'), false)
})
