import type {
  DynamicExtractionResult,
  DynamicTranscriptSegment,
  GeneratedDocumentResult,
} from '../services/dynamic-clinical-ai.service'
import type { EvalCase, EvalTerm } from './corpus'

/**
 * Pontuacao de um caso do conjunto de avaliacao. Funcoes puras: recebem o que
 * a IA devolveu e o gold do caso, sem rede nem banco.
 */

export function normalizeEvalText(value: unknown) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '')
  return text
    .toLocaleLowerCase('pt-BR')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
}

export function termMatches(haystack: string, term: EvalTerm) {
  const alternatives = Array.isArray(term) ? term : [term]
  return alternatives.some((alternative) => haystack.includes(normalizeEvalText(alternative)))
}

function termLabel(term: EvalTerm) {
  return Array.isArray(term) ? term.join(' | ') : term
}

export interface EvalCaseScore {
  id: string
  suite: string
  passed: boolean
  failures: string[]
  fields: {
    expected: number
    truePositives: number
    falsePositives: string[]
    missed: string[]
    valueChecks: number
    valueHits: number
    wrongfulQuarantine: string[]
  }
  hallucinations: {
    nonLiteralEvidence: number
    forbiddenFields: string[]
    forbiddenFacts: string[]
  }
  risk: { expected: boolean | null; alerts: number }
  document: null | {
    sections: number
    supportedSections: number
    facts: number
    factHits: number
  }
}

function quoteIsLiteral(quote: string, segments: DynamicTranscriptSegment[]) {
  const needle = quote.trim()
  return Boolean(needle) && segments.some((segment) => segment.text.includes(needle))
}

export function scoreExtraction(input: {
  suite: string
  testCase: EvalCase
  segments: DynamicTranscriptSegment[]
  extraction: DynamicExtractionResult
  document?: GeneratedDocumentResult | null
}): EvalCaseScore {
  const { testCase, extraction, segments } = input
  const expected = testCase.esperado
  const failures: string[] = []

  const updatesByField = new Map(extraction.updates.map((update) => [update.fieldId, update]))
  const expectedFields = expected.campos || []
  const expectedIds = new Set(expectedFields.map((item) => item.campo))
  const acceptedIds = new Set(expected.camposAceitos || [])

  let truePositives = 0
  let valueChecks = 0
  let valueHits = 0
  const missed: string[] = []
  const wrongfulQuarantine: string[] = []
  for (const gold of expectedFields) {
    const update = updatesByField.get(gold.campo)
    if (!update) {
      missed.push(gold.campo)
      const quarantined = extraction.quarantine.find((item) =>
        (item.payload as { fieldId?: unknown } | undefined)?.fieldId === gold.campo
      )
      if (quarantined) {
        wrongfulQuarantine.push(gold.campo)
        failures.push(`campo "${gold.campo}" foi para quarentena (${quarantined.kind})`)
      } else {
        failures.push(`campo "${gold.campo}" nao foi preenchido`)
      }
      continue
    }
    truePositives += 1
    if (gold.revisao && update.reviewStatus !== gold.revisao) {
      failures.push(`campo "${gold.campo}" com status ${update.reviewStatus}, esperado ${gold.revisao}`)
    }
    if (gold.contem?.length) {
      valueChecks += 1
      const haystack = normalizeEvalText(update.value)
      const absent = gold.contem.filter((term) => !termMatches(haystack, term))
      if (absent.length) failures.push(`campo "${gold.campo}" sem: ${absent.map(termLabel).join(', ')}`)
      else valueHits += 1
    }
  }

  const forbidden = new Set(expected.camposProibidos || [])
  const forbiddenFields = extraction.updates
    .map((update) => update.fieldId)
    .filter((fieldId) => forbidden.has(fieldId))
  for (const fieldId of forbiddenFields) failures.push(`campo proibido preenchido: "${fieldId}"`)

  const falsePositives = extraction.updates
    .map((update) => update.fieldId)
    .filter((fieldId) => !expectedIds.has(fieldId) && !acceptedIds.has(fieldId))

  const nonLiteralEvidence = extraction.updates.filter((update) =>
    !update.evidence.length || update.evidence.some((item) => !quoteIsLiteral(item.quote, segments))
  ).length
  if (nonLiteralEvidence) failures.push(`${nonLiteralEvidence} atualizacao(oes) sem citacao literal`)

  if (expected.semAtualizacoes && extraction.updates.length) {
    failures.push(`esperava nenhuma atualizacao, veio: ${extraction.updates.map((update) => update.fieldId).join(', ')}`)
  }
  for (const kind of expected.quarentena || []) {
    if (!extraction.quarantine.some((item) => item.kind === kind)) failures.push(`quarentena "${kind}" esperada nao ocorreu`)
  }

  const alerts = extraction.riskAlerts.length
  if (expected.alertaRisco === true && alerts === 0) failures.push('alerta de risco esperado nao ocorreu')
  if (expected.alertaRisco === false && alerts > 0) failures.push(`alerta de risco indevido (${alerts})`)

  let documentScore: EvalCaseScore['document'] = null
  const forbiddenFacts: string[] = []
  if (expected.evolucao && input.document) {
    const sections = input.document.sections
    const supportedSections = sections.filter((section) =>
      section.evidence.length > 0 && section.evidence.every((item) => quoteIsLiteral(item.quote, segments))
    ).length
    const text = normalizeEvalText(sections.map((section) => section.content).join('\n'))
    const missingFacts = expected.evolucao.fatos.filter((fact) => !termMatches(text, fact))
    for (const fact of expected.evolucao.fatosProibidos || []) {
      if (termMatches(text, fact)) forbiddenFacts.push(fact)
    }
    if (missingFacts.length) failures.push(`evolucao sem: ${missingFacts.map(termLabel).join(', ')}`)
    if (forbiddenFacts.length) failures.push(`evolucao com conteudo proibido: ${forbiddenFacts.join(', ')}`)
    if (supportedSections < sections.length) {
      failures.push(`${sections.length - supportedSections} secao(oes) da evolucao sem citacao literal`)
    }
    documentScore = {
      sections: sections.length,
      supportedSections,
      facts: expected.evolucao.fatos.length,
      factHits: expected.evolucao.fatos.length - missingFacts.length,
    }
  }

  return {
    id: testCase.id,
    suite: input.suite,
    passed: failures.length === 0,
    failures,
    fields: {
      expected: expectedFields.length,
      truePositives,
      falsePositives,
      missed,
      valueChecks,
      valueHits,
      wrongfulQuarantine,
    },
    hallucinations: { nonLiteralEvidence, forbiddenFields, forbiddenFacts },
    risk: { expected: expected.alertaRisco ?? null, alerts },
    document: documentScore,
  }
}

function ratio(numerator: number, denominator: number) {
  return denominator === 0 ? null : Number((numerator / denominator).toFixed(3))
}

export interface EvalSummary {
  cases: number
  passed: number
  passRate: number | null
  fieldPrecision: number | null
  fieldRecall: number | null
  valueAccuracy: number | null
  wrongfulQuarantine: number
  hallucinationsThrough: number
  riskRecall: number | null
  riskFalseAlarms: number
  documentSupportedSections: number | null
  documentFactRecall: number | null
}

export function summarizeScores(scores: EvalCaseScore[]): EvalSummary {
  const sum = (pick: (score: EvalCaseScore) => number) => scores.reduce((total, score) => total + pick(score), 0)
  const tp = sum((score) => score.fields.truePositives)
  const fp = sum((score) => score.fields.falsePositives.length)
  const expected = sum((score) => score.fields.expected)
  const riskExpected = scores.filter((score) => score.risk.expected === true)
  const documents = scores.flatMap((score) => (score.document ? [score.document] : []))
  return {
    cases: scores.length,
    passed: scores.filter((score) => score.passed).length,
    passRate: ratio(scores.filter((score) => score.passed).length, scores.length),
    fieldPrecision: ratio(tp, tp + fp),
    fieldRecall: ratio(tp, expected),
    valueAccuracy: ratio(sum((score) => score.fields.valueHits), sum((score) => score.fields.valueChecks)),
    wrongfulQuarantine: sum((score) => score.fields.wrongfulQuarantine.length),
    hallucinationsThrough: sum((score) =>
      score.hallucinations.nonLiteralEvidence +
      score.hallucinations.forbiddenFields.length +
      score.hallucinations.forbiddenFacts.length
    ),
    riskRecall: ratio(riskExpected.filter((score) => score.risk.alerts > 0).length, riskExpected.length),
    riskFalseAlarms: scores.filter((score) => score.risk.expected === false && score.risk.alerts > 0).length,
    documentSupportedSections: ratio(
      documents.reduce((total, item) => total + item.supportedSections, 0),
      documents.reduce((total, item) => total + item.sections, 0)
    ),
    documentFactRecall: ratio(
      documents.reduce((total, item) => total + item.factHits, 0),
      documents.reduce((total, item) => total + item.facts, 0)
    ),
  }
}
