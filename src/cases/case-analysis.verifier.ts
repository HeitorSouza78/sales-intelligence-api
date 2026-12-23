import { CaseDocumentType } from '@prisma/client';
import {
  extractNormalizedNumericTokens,
  hasQuantifierInversion,
  hasSpeakerRoleMismatch,
  NEGATION_MARKERS,
  normalizeForContiguousMatching,
  normalizeLegalText,
} from './forensic-text-normalizer.js';
import type { LegalThesisTemplate } from './legal-theses.constants.js';
import {
  type EvidentiaryWeight,
  parseSpeakerLabels,
  type SpeakerLabelsMap,
  type SpeakerLegalRole,
} from './speaker-roles.constants.js';
import {
  type ForensicTranscriptSegment,
  normalizeTranscriptSegments,
} from './speaker-samples.util.js';

export {
  extractNormalizedNumericTokens,
  hasQuantifierInversion,
  hasSpeakerRoleMismatch,
  NEGATION_MARKERS,
  normalizeForContiguousMatching,
  normalizeLegalText,
};

export const INFORMANT_EVIDENTIARY_WARNING =
  'Envolve depoimento de Informante (peso probatório reduzido) — recomenda-se reforço documental.';

export type FindingCategory =
  | 'POSSIVEL_CONTRADICAO'
  | 'DIVERGENCIA_TEMPORAL'
  | 'DIVERGENCIA_NUMERICA'
  | 'ADMISSAO_RELEVANTE'
  | 'INFORMACAO_COMPLEMENTAR'
  | 'CONTEXTO_INSUFICIENTE';

export const FINDING_CATEGORIES = new Set<FindingCategory>([
  'POSSIVEL_CONTRADICAO',
  'DIVERGENCIA_TEMPORAL',
  'DIVERGENCIA_NUMERICA',
  'ADMISSAO_RELEVANTE',
  'INFORMACAO_COMPLEMENTAR',
  'CONTEXTO_INSUFICIENTE',
]);

export type QuoteRejectReason =
  | 'MISSING_SEGMENT'
  | 'UNANCHORED'
  | 'NEGATION_MISMATCH'
  | 'NUMERIC_MISMATCH'
  | 'QUANTIFIER_MISMATCH'
  | 'SPEAKER_ROLE_MISMATCH'
  | 'PDF_UNANCHORED'
  | 'PDF_NEGATION_MISMATCH'
  | 'PDF_NUMERIC_MISMATCH'
  | 'PDF_QUANTIFIER_MISMATCH';

export interface DiscardReasonsStats {
  unanchored: number;
  negationMismatch: number;
  numericMismatch: number;
  quantifierMismatch: number;
  speakerRoleMismatch: number;
  pdfUnanchored: number;
  pdfNegationMismatch: number;
  pdfNumericMismatch: number;
  pdfQuantifierMismatch: number;
  missingSegment: number;
}

export interface VerifierMeetingInput {
  id: string;
  title: string;
  hearingLabel?: string | null;
  transcriptSegments: unknown;
  speakerLabels?: unknown;
}

export interface VerifierDocumentInput {
  id: string;
  docType: string;
  title: string;
  extractedText?: string | null;
  pageCount?: number | null;
}

export interface ForensicContextSegment {
  segmentId: string;
  speakerLabel: string;
  timestampSeconds: number;
  text: string;
}

export interface VerifiedVideoQuote {
  anchored: boolean;
  meetingId: string;
  hearingLabel: string;
  segmentIds: string[];
  startSeconds: number;
  endSeconds: number;
  verbatimQuote: string;
  actualSegmentText?: string;
  originalAiSegmentText?: string;
  prevSegment?: ForensicContextSegment | null;
  nextSegment?: ForensicContextSegment | null;
  prevSegmentText?: string | null;
  nextSegmentText?: string | null;
  speakerKey: string;
  speakerName?: string;
  speakerRole?: SpeakerLegalRole;
  evidentiaryWeight: EvidentiaryWeight;
}

export interface VerifyVideoQuoteOutcome {
  quote: VerifiedVideoQuote | null;
  reason?: QuoteRejectReason;
}

export interface VerifyDocumentQuoteOutcome {
  documentAnchored: boolean;
  reason?: QuoteRejectReason;
  actualDocumentText?: string;
}

export interface VerifiedDocumentContradiction {
  id: string;
  contradictionType:
    | 'POSSIVEL_CONFISSAO'
    | 'CONTRADICAO_PECA'
    | 'ADMISSAO_FAVORAVEL';
  findingCategory: FindingCategory;
  divergenceReason: string;
  isPotentialConfession: boolean;
  severity: 'ALTA' | 'MEDIA' | 'BAIXA';
  explanation: string;
  videoQuote: VerifiedVideoQuote;
  prevSegmentText?: string | null;
  nextSegmentText?: string | null;
  documentId: string;
  documentTitle: string;
  docType: string;
  documentPage: number;
  documentExcerpt: string;
  actualDocumentText?: string;
  documentAnchored: boolean;
  evidentiaryWarning?: string;
}

export interface VerifiedWitnessContradiction {
  id: string;
  topic: string;
  findingCategory: FindingCategory;
  divergenceReason: string;
  severity: 'ALTA' | 'MEDIA' | 'BAIXA';
  explanation: string;
  statementA: VerifiedVideoQuote;
  statementB: VerifiedVideoQuote;
  evidentiaryWarning?: string;
}

export interface VerifiedThesisCriterionResult {
  id: string;
  criterion: string;
  status: 'POSSIVEL_CONFISSAO' | 'PROVADO' | 'CONTRADITO' | 'NAO_ABORDADO';
  summary: string;
  evidences: VerifiedVideoQuote[];
  evidentiaryWarning?: string;
}

export interface VerifiedThesisMatrixItem {
  thesisKey: string;
  thesisTitle: string;
  criteria: VerifiedThesisCriterionResult[];
}

export interface VerifiedProceduralIncident {
  id: string;
  type:
    | 'CONTRADITA'
    | 'PROTESTO'
    | 'INDEFERIMENTO_PERGUNTA'
    | 'CERCEAMENTO_DEFESA'
    | 'PELA_ORDEM'
    | 'SUSPEICAO_IMPEDIMENTO'
    | 'ACAREACAO'
    | 'COMPROMISSO_LEGAL';
  label: string;
  meetingId: string;
  hearingLabel: string;
  segmentId: string;
  startSeconds: number;
  endSeconds: number;
  speakerKey: string;
  speakerName?: string;
  speakerRole?: SpeakerLegalRole;
  verbatimQuote: string;
}

export interface VerifiedCaseAnalysisResult {
  executiveOverview: string;
  documentContradictions: VerifiedDocumentContradiction[];
  witnessContradictions: VerifiedWitnessContradiction[];
  thesisMatrix: VerifiedThesisMatrixItem[];
  proceduralIncidents: VerifiedProceduralIncident[];
  stats: {
    meetingsAnalyzed: number;
    documentsAnalyzed: number;
    totalAnchoredFindings: number;
    potentialConfessionsCount: number;
    witnessContradictionsCount: number;
    proceduralIncidentsCount: number;
    discardedUnanchoredCount: number;
    discardReasons?: DiscardReasonsStats;
    totalTranscriptChars?: number;
    transcriptCoveragePct?: number;
    mapBlocksProcessed?: number;
    usedMapReduce?: boolean;
    ragChunksUsed?: number;
    ragMode?: 'PGVECTOR' | 'LEXICAL_FALLBACK';
    modelTier?: 'ENTERPRISE' | 'STANDARD';
  };
}

function tokenizeCanonWords(input: string): string[] {
  const norm = normalizeForContiguousMatching(input);
  if (!norm) return [];
  return norm.split(' ').filter((tok) => tok.length >= 1);
}

interface BestWindowMatch {
  passed: boolean;
  startTokenIdx: number;
  endTokenIdx: number;
  matchedSliceText: string;
  matchedWindowTokens: string[];
}

/**
 * Trava 1 — Correspondência Contígua (N-gramas / Subsequência densa em janela compacta).
 * Rejeita colagens artificiais de palavras soltas espalhadas por frases desconexas.
 */
function findBestContiguousWindow(
  quoteTokens: string[],
  windowTokens: string[],
  normQuote: string,
  normWindow: string,
): BestWindowMatch {
  if (quoteTokens.length === 0 || windowTokens.length === 0) {
    return {
      passed: false,
      startTokenIdx: 0,
      endTokenIdx: 0,
      matchedSliceText: '',
      matchedWindowTokens: [],
    };
  }

  // Caminho exato de substring contígua
  const exactPos = normWindow.indexOf(normQuote);
  if (exactPos >= 0) {
    const prefix = normWindow.slice(0, exactPos).trim();
    const startIdx = prefix ? prefix.split(' ').length : 0;
    const endIdx = Math.min(
      windowTokens.length - 1,
      startIdx + quoteTokens.length - 1,
    );
    const slice = windowTokens.slice(startIdx, endIdx + 1);
    return {
      passed: true,
      startTokenIdx: startIdx,
      endTokenIdx: endIdx,
      matchedSliceText: slice.join(' '),
      matchedWindowTokens: slice,
    };
  }

  const qLen = quoteTokens.length;
  const maxSpan =
    qLen <= 5
      ? qLen + 2
      : Math.min(windowTokens.length, Math.ceil(qLen * 1.45) + 2);

  const quoteBigrams: string[] = [];
  for (let i = 0; i < qLen - 1; i += 1) {
    quoteBigrams.push(`${quoteTokens[i]} ${quoteTokens[i + 1]}`);
  }

  let bestScore = -1;
  let bestBigramRatio = 0;
  let bestOrderedRatio = 0;
  let bestStart = 0;
  let bestEnd = Math.min(windowTokens.length - 1, maxSpan - 1);

  const maxStart = Math.max(
    0,
    windowTokens.length - Math.min(qLen, windowTokens.length),
  );
  for (let start = 0; start <= maxStart; start += 1) {
    const end = Math.min(windowTokens.length - 1, start + maxSpan - 1);
    const slice = windowTokens.slice(start, end + 1);

    let qi = 0;
    let firstHit = -1;
    let lastHit = -1;
    for (let wi = 0; wi < slice.length && qi < qLen; wi += 1) {
      if (slice[wi] === quoteTokens[qi]) {
        if (firstHit === -1) firstHit = wi;
        lastHit = wi;
        qi += 1;
      }
    }
    const orderedRatio = qi / qLen;

    let bigramRatio = 0;
    if (quoteBigrams.length > 0 && slice.length >= 2) {
      const sliceBigramSet = new Set<string>();
      for (let i = 0; i < slice.length - 1; i += 1) {
        sliceBigramSet.add(`${slice[i]} ${slice[i + 1]}`);
      }
      let bgMatches = 0;
      for (const bg of quoteBigrams) {
        if (sliceBigramSet.has(bg)) bgMatches += 1;
      }
      bigramRatio = bgMatches / quoteBigrams.length;
    }

    const combined = orderedRatio * 0.55 + bigramRatio * 0.45;
    if (combined > bestScore) {
      bestScore = combined;
      bestOrderedRatio = orderedRatio;
      bestBigramRatio = bigramRatio;
      bestStart = firstHit >= 0 ? start + firstHit : start;
      bestEnd = lastHit >= 0 ? start + lastHit : end;
    }
  }

  const passed =
    qLen <= 5
      ? bestOrderedRatio >= 0.85 && bestEnd - bestStart + 1 <= qLen + 2
      : bestBigramRatio >= 0.65 || bestOrderedRatio >= 0.75;

  const matchedTokens = windowTokens.slice(bestStart, bestEnd + 1);
  return {
    passed,
    startTokenIdx: bestStart,
    endTokenIdx: bestEnd,
    matchedSliceText: matchedTokens.join(' '),
    matchedWindowTokens: matchedTokens,
  };
}

function countNegations(tokens: string[]): number {
  let count = 0;
  for (const tok of tokens) {
    if (NEGATION_MARKERS.has(tok)) count += 1;
  }
  return count;
}

function formatContextSpeakerLabel(
  seg: ForensicTranscriptSegment,
  labels: SpeakerLabelsMap | null,
): string {
  const speakerKey = seg.speaker?.trim() || 'Speaker 0';
  const label = labels?.[speakerKey];
  if (label?.name && label?.role) {
    return `${label.name} (${label.role})`;
  }
  return label?.name || speakerKey;
}

function buildContextSegment(
  seg: ForensicTranscriptSegment | undefined,
  labels: SpeakerLabelsMap | null,
): ForensicContextSegment | null {
  if (!seg) return null;
  return {
    segmentId: seg.id,
    speakerLabel: formatContextSpeakerLabel(seg, labels),
    timestampSeconds: Math.max(0, Math.floor(seg.startSeconds)),
    text: seg.text.trim(),
  };
}

/**
 * Verificador Forense V3 (5 travas cumulativas no áudio):
 *  1. Correspondência contígua (bigramas / subsequência compacta com normalização numérica pt-BR)
 *  2. Polaridade e negações exatas (incluindo "tampouco")
 *  3. Números, valores, horários e expressões temporais por extenso
 *  4. Inversão de quantificadores (sempre/às vezes, mais de/menos de, todos/alguns)
 *  5. Preservação de actualSegmentText, originalAiSegmentText e contexto ±1 (prevSegment / nextSegment)
 */
export function verifyVideoQuoteDetailed(
  meeting: VerifierMeetingInput,
  rawSegmentIds: unknown,
  rawVerbatimQuote: unknown,
): VerifyVideoQuoteOutcome {
  const segments = normalizeTranscriptSegments(meeting.transcriptSegments);
  if (!segments || segments.length === 0) {
    return { quote: null, reason: 'MISSING_SEGMENT' };
  }

  const verbatimQuote =
    typeof rawVerbatimQuote === 'string' ? rawVerbatimQuote.trim() : '';
  if (!verbatimQuote) {
    return { quote: null, reason: 'UNANCHORED' };
  }

  const requestedIds = Array.isArray(rawSegmentIds)
    ? rawSegmentIds
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter(Boolean)
    : [];
  if (requestedIds.length === 0) {
    return { quote: null, reason: 'MISSING_SEGMENT' };
  }

  // Aceita tanto "S003" quanto "M1:S003"
  const cleanIds = requestedIds.map((id) => {
    const colonIdx = id.indexOf(':');
    return colonIdx >= 0 ? id.slice(colonIdx + 1) : id;
  });

  const indexById = new Map<string, number>();
  segments.forEach((seg, idx) => indexById.set(seg.id, idx));

  const matchedIndices: number[] = [];
  for (const segId of cleanIds) {
    const idx = indexById.get(segId);
    if (idx !== undefined) {
      matchedIndices.push(idx);
    }
  }
  if (matchedIndices.length === 0) {
    return { quote: null, reason: 'MISSING_SEGMENT' };
  }

  const minIdx = Math.max(0, Math.min(...matchedIndices) - 1);
  const maxIdx = Math.min(segments.length - 1, Math.max(...matchedIndices) + 1);
  const windowRawText = segments
    .slice(minIdx, maxIdx + 1)
    .map((s) => s.text)
    .join(' ');

  const normQuote = normalizeForContiguousMatching(verbatimQuote);
  const normWindow = normalizeForContiguousMatching(windowRawText);
  const quoteTokens = tokenizeCanonWords(verbatimQuote);
  const windowTokens = tokenizeCanonWords(windowRawText);

  // TRAVA 4 (Quantificadores): checa antes da janela de contiguidade para reportar QUANTIFIER_MISMATCH
  // quando o LLM altera apenas o quantificador ("às vezes" -> "sempre", "menos de" -> "mais de")
  const matchedSegRawText = Array.from(new Set(matchedIndices))
    .sort((a, b) => a - b)
    .map((i) => segments[i].text)
    .join(' ');
  if (hasQuantifierInversion(verbatimQuote, matchedSegRawText)) {
    return { quote: null, reason: 'QUANTIFIER_MISMATCH' };
  }

  // TRAVA 1: Correspondência Contígua
  const match = findBestContiguousWindow(
    quoteTokens,
    windowTokens,
    normQuote,
    normWindow,
  );
  if (!match.passed) {
    // Se falhou em contiguidade mas há divergência numérica clara, reporta NUMERIC_MISMATCH
    const quoteNumsFallback = extractNormalizedNumericTokens(verbatimQuote);
    if (quoteNumsFallback.length > 0) {
      const realNumsSet = new Set(extractNormalizedNumericTokens(windowRawText));
      for (const numTok of quoteNumsFallback) {
        if (!realNumsSet.has(numTok)) {
          return { quote: null, reason: 'NUMERIC_MISMATCH' };
        }
      }
    }
    return { quote: null, reason: 'UNANCHORED' };
  }

  // TRAVA 2: Polaridade e Negações Exatas (inclui 1 token imediatamente antes para detectar omissão de "não"/"tampouco")
  const contextStart = Math.max(0, match.startTokenIdx - 1);
  const contextEnd = Math.min(windowTokens.length - 1, match.endTokenIdx);
  const realWindowWithLead = windowTokens.slice(contextStart, contextEnd + 1);
  const quoteNegs = countNegations(quoteTokens);
  const realNegs = countNegations(realWindowWithLead);
  if (quoteNegs !== realNegs) {
    return { quote: null, reason: 'NEGATION_MISMATCH' };
  }

  // TRAVA 3: Números, Valores e Horários Exatos dentro da janela contígua casada
  const quoteNums = extractNormalizedNumericTokens(verbatimQuote);
  const realSliceNums = extractNormalizedNumericTokens(match.matchedSliceText);
  if (quoteNums.length > 0 || realSliceNums.length > 0) {
    const realNumsSet = new Set(realSliceNums);
    for (const numTok of quoteNums) {
      if (!realNumsSet.has(numTok)) {
        return { quote: null, reason: 'NUMERIC_MISMATCH' };
      }
    }
    // Impede que a citação pule um número real dentro da janela casada para casar outro número mais adiante
    if (
      quoteNums.length > 0 &&
      realSliceNums.length > quoteNums.length
    ) {
      return { quote: null, reason: 'NUMERIC_MISMATCH' };
    }
  }

  // TRAVA 5: Preservação da Fala Literal Real + Contexto ±1 determinístico
  const uniqueIndices = Array.from(new Set(matchedIndices)).sort((a, b) => a - b);
  const resolvedSegments = uniqueIndices.map((i) => segments[i]);
  const actualSegmentText = resolvedSegments.map((s) => s.text).join(' ').trim();
  const hasManualEdit = resolvedSegments.some(
    (s) => Boolean(s.originalText && s.originalText !== s.text),
  );
  const originalAiSegmentText = hasManualEdit
    ? resolvedSegments
        .map((s) => s.originalText || s.text)
        .join(' ')
        .trim()
    : undefined;

  const primaryIdx = uniqueIndices[0];
  const lastIdx = uniqueIndices[uniqueIndices.length - 1];
  const primarySeg: ForensicTranscriptSegment = resolvedSegments[0];
  const lastSeg: ForensicTranscriptSegment =
    resolvedSegments[resolvedSegments.length - 1];
  const speakerKey = primarySeg.speaker?.trim() || 'Speaker 0';
  const labels: SpeakerLabelsMap | null = parseSpeakerLabels(
    meeting.speakerLabels,
  );
  const label = labels?.[speakerKey];

  const prevSegment = buildContextSegment(segments[primaryIdx - 1], labels);
  const nextSegment = buildContextSegment(segments[lastIdx + 1], labels);

  return {
    quote: {
      anchored: true,
      meetingId: meeting.id,
      hearingLabel: meeting.hearingLabel?.trim() || meeting.title,
      segmentIds: resolvedSegments.map((s) => s.id),
      startSeconds: Math.max(0, Math.floor(primarySeg.startSeconds)),
      endSeconds: Math.max(
        Math.floor(primarySeg.startSeconds),
        Math.ceil(lastSeg.endSeconds),
      ),
      verbatimQuote,
      actualSegmentText,
      ...(originalAiSegmentText ? { originalAiSegmentText } : {}),
      prevSegment,
      nextSegment,
      prevSegmentText: prevSegment?.text ?? null,
      nextSegmentText: nextSegment?.text ?? null,
      speakerKey,
      ...(label?.name ? { speakerName: label.name } : {}),
      ...(label?.role ? { speakerRole: label.role } : {}),
      evidentiaryWeight: label?.evidentiaryWeight ?? 'NEUTRAL',
    },
  };
}

export function verifyVideoQuote(
  meeting: VerifierMeetingInput,
  rawSegmentIds: unknown,
  rawVerbatimQuote: unknown,
): VerifiedVideoQuote | null {
  return verifyVideoQuoteDetailed(meeting, rawSegmentIds, rawVerbatimQuote)
    .quote;
}

export function extractPageTextFromDocument(
  extractedText: string | null | undefined,
  pageNumber: number,
): string {
  if (!extractedText) return '';
  const regex = /\[\[PAGE:(\d+)\]\]\s*([\s\S]*?)(?=\[\[PAGE:\d+\]\]|$)/g;
  let match: RegExpExecArray | null;
  let foundAnyPageMarker = false;
  while ((match = regex.exec(extractedText)) !== null) {
    foundAnyPageMarker = true;
    if (Number(match[1]) === pageNumber) {
      return match[2].trim();
    }
  }
  return foundAnyPageMarker ? '' : extractedText;
}

function extractRawSentenceSlice(
  pageText: string,
  quoteRaw: string,
): string {
  const trimmed = pageText.trim();
  if (!trimmed) return '';
  const normPage = normalizeLegalText(trimmed);
  const normQuote = normalizeLegalText(quoteRaw);
  if (normQuote.length >= 10) {
    const pos = normPage.indexOf(normQuote);
    if (pos >= 0) {
      const approxStart = Math.max(0, pos - 40);
      const approxEnd = Math.min(trimmed.length, pos + quoteRaw.length + 60);
      return trimmed.slice(approxStart, approxEnd).trim();
    }
  }
  return trimmed.slice(0, 420);
}

function verifyQuoteAgainstPageWindow(
  excerpt: string,
  pageText: string,
): VerifyDocumentQuoteOutcome {
  const normQuote = normalizeForContiguousMatching(excerpt);
  const normPage = normalizeForContiguousMatching(pageText);
  const quoteTokens = tokenizeCanonWords(excerpt);
  const pageTokens = tokenizeCanonWords(pageText);

  if (quoteTokens.length === 0 || pageTokens.length === 0) {
    return { documentAnchored: false, reason: 'PDF_UNANCHORED' };
  }

  // Trava 4 PDF (Quantificadores)
  if (hasQuantifierInversion(excerpt, pageText)) {
    return { documentAnchored: false, reason: 'PDF_QUANTIFIER_MISMATCH' };
  }

  // Trava 3 PDF (Números, Datas, Horários e Extenso)
  const quoteNums = extractNormalizedNumericTokens(excerpt);
  if (quoteNums.length > 0) {
    const pageNumsSet = new Set(extractNormalizedNumericTokens(pageText));
    for (const numTok of quoteNums) {
      if (!pageNumsSet.has(numTok)) {
        return { documentAnchored: false, reason: 'PDF_NUMERIC_MISMATCH' };
      }
    }
  }

  // Trava 1 PDF (Contiguidade na página)
  const match = findBestContiguousWindow(
    quoteTokens,
    pageTokens,
    normQuote,
    normPage,
  );
  if (!match.passed) {
    return { documentAnchored: false, reason: 'PDF_UNANCHORED' };
  }

  // Trava 2 PDF (Polaridade e Negações Exatas com lead token)
  const contextStart = Math.max(0, match.startTokenIdx - 1);
  const contextEnd = Math.min(pageTokens.length - 1, match.endTokenIdx);
  const realWindowWithLead = pageTokens.slice(contextStart, contextEnd + 1);
  const quoteNegs = countNegations(quoteTokens);
  const realNegs = countNegations(realWindowWithLead);
  if (quoteNegs !== realNegs) {
    return { documentAnchored: false, reason: 'PDF_NEGATION_MISMATCH' };
  }

  return {
    documentAnchored: true,
    actualDocumentText: extractRawSentenceSlice(pageText, excerpt),
  };
}

/**
 * Verificador Forense V3 no Lado do PDF (4 travas cumulativas):
 * Confronta a citação contra [[PAGE:N]] (e quebra de página N+1 se o trecho cruza o fim da página).
 */
export function verifyDocumentQuote(
  document: VerifierDocumentInput,
  pageNumber: number,
  excerpt: string,
): VerifyDocumentQuoteOutcome {
  const cleanExcerpt = excerpt.trim();
  if (!cleanExcerpt || !document.extractedText) {
    return { documentAnchored: false, reason: 'PDF_UNANCHORED' };
  }
  const safePage = Math.max(1, Math.floor(pageNumber || 1));
  const exactPageText = extractPageTextFromDocument(
    document.extractedText,
    safePage,
  );
  if (!exactPageText) {
    return { documentAnchored: false, reason: 'PDF_UNANCHORED' };
  }

  const exactRes = verifyQuoteAgainstPageWindow(cleanExcerpt, exactPageText);
  if (exactRes.documentAnchored) {
    return exactRes;
  }

  // Se falhou por negação, número ou quantificador na própria página, rejeita imediatamente
  if (
    exactRes.reason === 'PDF_NEGATION_MISMATCH' ||
    exactRes.reason === 'PDF_NUMERIC_MISMATCH' ||
    exactRes.reason === 'PDF_QUANTIFIER_MISMATCH'
  ) {
    return exactRes;
  }

  // Trata quebra de página apenas quando o trecho realmente COMEÇA no final da pág. N e continua na pág. N+1
  const nextPageText = extractPageTextFromDocument(
    document.extractedText,
    safePage + 1,
  );
  if (nextPageText) {
    const tailTokens = tokenizeCanonWords(exactPageText.slice(-260));
    const quoteTokens = tokenizeCanonWords(cleanExcerpt);
    const tailSet = new Set(tailTokens);
    const overlapAtTail = quoteTokens
      .slice(0, Math.min(4, quoteTokens.length))
      .filter((tok) => tailSet.has(tok)).length;
    if (overlapAtTail >= 2) {
      const boundaryText = `${exactPageText.slice(-260)} ${nextPageText.slice(0, 260)}`;
      const boundaryRes = verifyQuoteAgainstPageWindow(
        cleanExcerpt,
        boundaryText,
      );
      if (boundaryRes.documentAnchored) {
        return boundaryRes;
      }
    }
  }

  return exactRes;
}

export function isPotentialRealConfession(params: {
  speakerRole?: SpeakerLegalRole;
  evidentiaryWeight: EvidentiaryWeight;
  docType: string;
}): boolean {
  if (params.evidentiaryWeight !== 'CONFESSION_CAPABLE') {
    return false;
  }
  if (
    params.speakerRole === 'PREPOSTO_REU' &&
    params.docType === CaseDocumentType.CONTESTACAO
  ) {
    return true;
  }
  if (
    params.speakerRole === 'RECLAMANTE_AUTOR' &&
    (params.docType === CaseDocumentType.PETICAO_INICIAL ||
      params.docType === CaseDocumentType.REPLICA)
  ) {
    return true;
  }
  return false;
}

export function normalizeFindingCategory(params: {
  rawCategory?: unknown;
  isPotentialConfession?: boolean;
  contradictionType?: string;
  explanation?: string;
  quoteText?: string;
  documentExcerpt?: string;
}): FindingCategory {
  if (typeof params.rawCategory === 'string') {
    const upper = params.rawCategory.trim().toUpperCase() as FindingCategory;
    if (FINDING_CATEGORIES.has(upper)) {
      return upper;
    }
  }

  if (
    params.isPotentialConfession ||
    params.contradictionType === 'ADMISSAO_FAVORAVEL'
  ) {
    return 'ADMISSAO_RELEVANTE';
  }

  const combined = `${params.explanation ?? ''} ${params.quoteText ?? ''} ${params.documentExcerpt ?? ''}`;
  const norm = normalizeLegalText(combined);

  // Detecta divergência temporal (horários, datas, jornadas, intervalo)
  if (
    /\b\d{1,2}\s*(?:h|:)\s*\d{0,2}\b|\bhorari[oa]|\bminut|\bintervalo|\bdata\b|\bmes\b|\bano\b|\bjornada\b/.test(
      norm,
    )
  ) {
    return 'DIVERGENCIA_TEMPORAL';
  }

  // Detecta divergência numérica (valores, percentuais, quantidades)
  if (
    /\br\$|\bvalor|\bsalario|\bcomissao|\b%|\bpercentual|\bquantidad/.test(norm) ||
    extractNormalizedNumericTokens(combined).length >= 2
  ) {
    return 'DIVERGENCIA_NUMERICA';
  }

  return 'POSSIVEL_CONTRADICAO';
}

function buildDefaultDivergenceReason(params: {
  category: FindingCategory;
  documentTitle?: string;
  documentPage?: number;
  topic?: string;
}): string {
  switch (params.category) {
    case 'ADMISSAO_RELEVANTE':
      return params.documentTitle
        ? `Declaração de parte/preposto com potencial impacto frente à peça "${params.documentTitle}" (pág. ${params.documentPage ?? 1}) — conferir no áudio.`
        : 'Declaração de parte/preposto potencialmente relevante — conferir no áudio.';
    case 'DIVERGENCIA_TEMPORAL':
      return 'Divergência de horário, duração ou marco temporal entre as fontes comparadas.';
    case 'DIVERGENCIA_NUMERICA':
      return 'Divergência de valor, percentual ou quantidade entre as fontes comparadas.';
    case 'INFORMACAO_COMPLEMENTAR':
      return 'Fato adicional mencionado em audiência que complementa o conjunto documental.';
    case 'CONTEXTO_INSUFICIENTE':
      return 'Trecho isolado que exige audição do entorno para confirmação jurídica.';
    default:
      return params.topic
        ? `Divergência fática sobre "${params.topic}" — conferir contexto no áudio.`
        : 'Possível divergência entre a declaração oral e o conteúdo documental.';
  }
}

const PROCEDURAL_PATTERNS: Array<{
  type: VerifiedProceduralIncident['type'];
  label: string;
  regex: RegExp;
}> = [
  {
    type: 'CONTRADITA',
    label: 'Contradita de Testemunha',
    regex: /\bcontradit[a-zçãõ]*\b/i,
  },
  {
    type: 'PROTESTO',
    label: 'Protesto em Ata',
    regex: /\bprotest[oa]s?\b/i,
  },
  {
    type: 'INDEFERIMENTO_PERGUNTA',
    label: 'Indeferimento de Pergunta',
    regex: /\bindefir[oa]\b|\bindeferid[ao]s?\b|\bindeferimento\b/i,
  },
  {
    type: 'CERCEAMENTO_DEFESA',
    label: 'Cerceamento de Defesa',
    regex: /\bcerceamento\b/i,
  },
  {
    type: 'PELA_ORDEM',
    label: 'Questão de Ordem',
    regex: /\bpela\s+ordem\b/i,
  },
  {
    type: 'SUSPEICAO_IMPEDIMENTO',
    label: 'Suspeição / Impedimento',
    regex: /\bsuspei[cç][aã]o\b|\bimpedimento\b|\bamigo\s+[ií]ntimo\b/i,
  },
  {
    type: 'ACAREACAO',
    label: 'Pedido de Acareação',
    regex: /\bacarea[cç][aã]o\b/i,
  },
  {
    type: 'COMPROMISSO_LEGAL',
    label: 'Compromisso Legal / Informante',
    regex:
      /\bcompromisso\s+legal\b|\bsem\s+compromisso\b|\bouvid[ao]\s+como\s+informante\b/i,
  },
];

export function scanProceduralIncidents(
  meetings: VerifierMeetingInput[],
): VerifiedProceduralIncident[] {
  const incidents: VerifiedProceduralIncident[] = [];
  let seq = 1;

  for (const meeting of meetings) {
    const segments = normalizeTranscriptSegments(meeting.transcriptSegments);
    if (!segments) continue;
    const labels = parseSpeakerLabels(meeting.speakerLabels);
    const hearingLabel = meeting.hearingLabel?.trim() || meeting.title;
    const seen = new Set<string>();

    for (const seg of segments) {
      const speakerKey = seg.speaker?.trim() || 'Speaker 0';
      const label = labels?.[speakerKey];
      for (const pattern of PROCEDURAL_PATTERNS) {
        if (!pattern.regex.test(seg.text)) continue;
        const dedup = `${seg.id}:${pattern.type}`;
        if (seen.has(dedup)) continue;
        seen.add(dedup);
        incidents.push({
          id: `inc_${seq++}`,
          type: pattern.type,
          label: pattern.label,
          meetingId: meeting.id,
          hearingLabel,
          segmentId: seg.id,
          startSeconds: Math.max(0, Math.floor(seg.startSeconds)),
          endSeconds: Math.max(
            Math.floor(seg.startSeconds),
            Math.ceil(seg.endSeconds),
          ),
          speakerKey,
          ...(label?.name ? { speakerName: label.name } : {}),
          ...(label?.role ? { speakerRole: label.role } : {}),
          verbatimQuote: seg.text.slice(0, 420),
        });
      }
    }
  }

  return incidents;
}

function normalizeSeverity(raw: unknown): 'ALTA' | 'MEDIA' | 'BAIXA' {
  const val = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (val === 'ALTA' || val === 'HIGH') return 'ALTA';
  if (val === 'BAIXA' || val === 'LOW') return 'BAIXA';
  return 'MEDIA';
}

export function verifyAndNormalizeCrossAnalysis(params: {
  rawModelOutput: Record<string, unknown>;
  meetings: VerifierMeetingInput[];
  documents: VerifierDocumentInput[];
  selectedTheses: LegalThesisTemplate[];
  meetingAliasToId?: Map<string, string>;
}): VerifiedCaseAnalysisResult {
  const { rawModelOutput, meetings, documents, selectedTheses } = params;
  const meetingById = new Map<string, VerifierMeetingInput>();
  for (const m of meetings) meetingById.set(m.id, m);

  const resolveMeeting = (rawId: unknown): VerifierMeetingInput | undefined => {
    if (typeof rawId !== 'string') return undefined;
    const key = rawId.trim();
    const mappedId = params.meetingAliasToId?.get(key) ?? key;
    return meetingById.get(mappedId);
  };

  const docById = new Map<string, VerifierDocumentInput>();
  for (const d of documents) docById.set(d.id, d);

  const discardReasons: DiscardReasonsStats = {
    unanchored: 0,
    negationMismatch: 0,
    numericMismatch: 0,
    quantifierMismatch: 0,
    speakerRoleMismatch: 0,
    pdfUnanchored: 0,
    pdfNegationMismatch: 0,
    pdfNumericMismatch: 0,
    pdfQuantifierMismatch: 0,
    missingSegment: 0,
  };

  const recordDiscard = (reason?: QuoteRejectReason) => {
    switch (reason) {
      case 'NEGATION_MISMATCH':
        discardReasons.negationMismatch += 1;
        break;
      case 'NUMERIC_MISMATCH':
        discardReasons.numericMismatch += 1;
        break;
      case 'QUANTIFIER_MISMATCH':
        discardReasons.quantifierMismatch += 1;
        break;
      case 'SPEAKER_ROLE_MISMATCH':
        discardReasons.speakerRoleMismatch += 1;
        break;
      case 'PDF_UNANCHORED':
        discardReasons.pdfUnanchored += 1;
        break;
      case 'PDF_NEGATION_MISMATCH':
        discardReasons.pdfNegationMismatch += 1;
        break;
      case 'PDF_NUMERIC_MISMATCH':
        discardReasons.pdfNumericMismatch += 1;
        break;
      case 'PDF_QUANTIFIER_MISMATCH':
        discardReasons.pdfQuantifierMismatch += 1;
        break;
      case 'MISSING_SEGMENT':
        discardReasons.missingSegment += 1;
        break;
      default:
        discardReasons.unanchored += 1;
        break;
    }
  };

  // 1) Depoimentos x Peças (PDFs)
  const documentContradictions: VerifiedDocumentContradiction[] = [];
  const rawDocList = Array.isArray(rawModelOutput.documentContradictions)
    ? rawModelOutput.documentContradictions
    : [];
  let docSeq = 1;

  for (const entry of rawDocList) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const meeting = resolveMeeting(obj.meetingId);
    if (!meeting) {
      recordDiscard('MISSING_SEGMENT');
      continue;
    }
    const outcome = verifyVideoQuoteDetailed(
      meeting,
      obj.segmentIds,
      obj.verbatimQuote,
    );
    if (!outcome.quote) {
      recordDiscard(outcome.reason);
      continue;
    }
    const videoQuote = outcome.quote;

    const doc =
      typeof obj.documentId === 'string'
        ? docById.get(obj.documentId.trim())
        : undefined;
    if (!doc) {
      recordDiscard('MISSING_SEGMENT');
      continue;
    }

    const explanation =
      typeof obj.explanation === 'string' && obj.explanation.trim()
        ? obj.explanation.trim().slice(0, 900)
        : 'Possível divergência identificada entre o depoimento oral e a peça processual.';

    // Trava de Coerência de Falante (V3)
    if (hasSpeakerRoleMismatch(explanation, videoQuote.speakerRole)) {
      recordDiscard('SPEAKER_ROLE_MISMATCH');
      continue;
    }

    const documentPage = Math.max(
      1,
      Math.floor(Number(obj.documentPage) || 1),
    );
    const documentExcerpt =
      typeof obj.documentExcerpt === 'string'
        ? obj.documentExcerpt.trim().slice(0, 600)
        : '';

    const docOutcome = verifyDocumentQuote(doc, documentPage, documentExcerpt);

    // Se a peça tem texto extraído e a citação do PDF falhou nas travas V3, descarta o achado
    if (doc.extractedText && documentExcerpt && !docOutcome.documentAnchored) {
      recordDiscard(docOutcome.reason ?? 'PDF_UNANCHORED');
      continue;
    }

    const isConfession = isPotentialRealConfession({
      speakerRole: videoQuote.speakerRole,
      evidentiaryWeight: videoQuote.evidentiaryWeight,
      docType: doc.docType,
    });

    const rawType =
      typeof obj.contradictionType === 'string'
        ? obj.contradictionType.trim().toUpperCase()
        : '';
    const contradictionType: VerifiedDocumentContradiction['contradictionType'] =
      isConfession
        ? 'POSSIVEL_CONFISSAO'
        : rawType === 'ADMISSAO_FAVORAVEL'
          ? 'ADMISSAO_FAVORAVEL'
          : 'CONTRADICAO_PECA';

    const findingCategory = normalizeFindingCategory({
      rawCategory: obj.findingCategory,
      isPotentialConfession: isConfession,
      contradictionType,
      explanation,
      quoteText: videoQuote.verbatimQuote,
      documentExcerpt,
    });

    const divergenceReason =
      typeof obj.divergenceReason === 'string' && obj.divergenceReason.trim()
        ? obj.divergenceReason.trim().slice(0, 260)
        : buildDefaultDivergenceReason({
            category: findingCategory,
            documentTitle: doc.title,
            documentPage,
          });

    documentContradictions.push({
      id: `doc_${docSeq++}`,
      contradictionType,
      findingCategory,
      divergenceReason,
      isPotentialConfession: isConfession,
      severity: isConfession ? 'ALTA' : normalizeSeverity(obj.severity),
      explanation,
      videoQuote,
      prevSegmentText: videoQuote.prevSegmentText ?? null,
      nextSegmentText: videoQuote.nextSegmentText ?? null,
      documentId: doc.id,
      documentTitle: doc.title,
      docType: String(doc.docType),
      documentPage,
      documentExcerpt,
      ...(docOutcome.actualDocumentText
        ? { actualDocumentText: docOutcome.actualDocumentText }
        : {}),
      documentAnchored: docOutcome.documentAnchored,
      ...(videoQuote.evidentiaryWeight === 'REDUCED'
        ? { evidentiaryWarning: INFORMANT_EVIDENTIARY_WARNING }
        : {}),
    });
  }

  // 2) Contradições entre Depoentes (Multi-vídeo ou mesmo vídeo)
  const witnessContradictions: VerifiedWitnessContradiction[] = [];
  const rawWitList = Array.isArray(rawModelOutput.witnessContradictions)
    ? rawModelOutput.witnessContradictions
    : [];
  let witSeq = 1;

  for (const entry of rawWitList) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const rawA = obj.statementA as Record<string, unknown> | undefined;
    const rawB = obj.statementB as Record<string, unknown> | undefined;
    if (!rawA || !rawB) {
      recordDiscard('MISSING_SEGMENT');
      continue;
    }
    const meetingA = resolveMeeting(rawA.meetingId);
    const meetingB = resolveMeeting(rawB.meetingId);
    if (!meetingA || !meetingB) {
      recordDiscard('MISSING_SEGMENT');
      continue;
    }
    const outA = verifyVideoQuoteDetailed(
      meetingA,
      rawA.segmentIds,
      rawA.verbatimQuote,
    );
    const outB = verifyVideoQuoteDetailed(
      meetingB,
      rawB.segmentIds,
      rawB.verbatimQuote,
    );
    if (!outA.quote || !outB.quote) {
      recordDiscard(!outA.quote ? outA.reason : outB.reason);
      continue;
    }
    const quoteA = outA.quote;
    const quoteB = outB.quote;

    const topic =
      typeof obj.topic === 'string' && obj.topic.trim()
        ? obj.topic.trim().slice(0, 180)
        : 'Possível divergência fática entre depoimentos';
    const explanation =
      typeof obj.explanation === 'string' && obj.explanation.trim()
        ? obj.explanation.trim().slice(0, 900)
        : 'Depoentes apresentaram versões potencialmente conflitantes sobre o mesmo fato — conferir no áudio.';

    const findingCategory = normalizeFindingCategory({
      rawCategory: obj.findingCategory,
      explanation,
      quoteText: `${quoteA.verbatimQuote} ${quoteB.verbatimQuote}`,
    });

    const divergenceReason =
      typeof obj.divergenceReason === 'string' && obj.divergenceReason.trim()
        ? obj.divergenceReason.trim().slice(0, 260)
        : buildDefaultDivergenceReason({ category: findingCategory, topic });

    const involvesInformant =
      quoteA.evidentiaryWeight === 'REDUCED' ||
      quoteB.evidentiaryWeight === 'REDUCED';

    witnessContradictions.push({
      id: `wit_${witSeq++}`,
      topic,
      findingCategory,
      divergenceReason,
      severity: normalizeSeverity(obj.severity),
      explanation,
      statementA: quoteA,
      statementB: quoteB,
      ...(involvesInformant
        ? { evidentiaryWarning: INFORMANT_EVIDENTIARY_WARNING }
        : {}),
    });
  }

  // 3) Matriz de Prova por Tese
  const thesisMatrix: VerifiedThesisMatrixItem[] = [];
  const rawMatrix = Array.isArray(rawModelOutput.thesisMatrix)
    ? rawModelOutput.thesisMatrix
    : [];
  let thesisIdx = 0;

  for (const rawThesis of rawMatrix) {
    if (!rawThesis || typeof rawThesis !== 'object') continue;
    thesisIdx += 1;
    const obj = rawThesis as Record<string, unknown>;
    const thesisKey =
      typeof obj.thesisKey === 'string' && obj.thesisKey.trim()
        ? obj.thesisKey.trim()
        : (selectedTheses[thesisIdx - 1]?.key ?? `THESIS_${thesisIdx}`);
    const thesisTitle =
      typeof obj.thesisTitle === 'string' && obj.thesisTitle.trim()
        ? obj.thesisTitle.trim()
        : (selectedTheses.find((t) => t.key === thesisKey)?.title ?? thesisKey);

    const rawCriteria = Array.isArray(obj.criteria) ? obj.criteria : [];
    const verifiedCriteria: VerifiedThesisCriterionResult[] = [];
    let critIdx = 0;

    for (const rawCrit of rawCriteria) {
      if (!rawCrit || typeof rawCrit !== 'object') continue;
      critIdx += 1;
      const cObj = rawCrit as Record<string, unknown>;
      const rawEvidences = Array.isArray(cObj.evidences) ? cObj.evidences : [];
      const verifiedEvidences: VerifiedVideoQuote[] = [];

      for (const rawEv of rawEvidences) {
        if (!rawEv || typeof rawEv !== 'object') continue;
        const evObj = rawEv as Record<string, unknown>;
        const evMeeting = resolveMeeting(evObj.meetingId);
        if (!evMeeting) {
          recordDiscard('MISSING_SEGMENT');
          continue;
        }
        const outcome = verifyVideoQuoteDetailed(
          evMeeting,
          evObj.segmentIds,
          evObj.verbatimQuote,
        );
        if (!outcome.quote) {
          recordDiscard(outcome.reason);
          continue;
        }
        verifiedEvidences.push(outcome.quote);
      }

      const rawStatus =
        typeof cObj.status === 'string'
          ? cObj.status.trim().toUpperCase()
          : 'NAO_ABORDADO';
      let status: VerifiedThesisCriterionResult['status'] =
        rawStatus === 'POSSIVEL_CONFISSAO' ||
        rawStatus === 'PROVADO' ||
        rawStatus === 'CONTRADITO' ||
        rawStatus === 'NAO_ABORDADO'
          ? rawStatus
          : 'NAO_ABORDADO';

      if (verifiedEvidences.length === 0 && status !== 'NAO_ABORDADO') {
        status = 'NAO_ABORDADO';
      }

      const hasInformant = verifiedEvidences.some(
        (ev) => ev.evidentiaryWeight === 'REDUCED',
      );

      verifiedCriteria.push({
        id: `th_${thesisIdx}_${critIdx}`,
        criterion:
          typeof cObj.criterion === 'string' && cObj.criterion.trim()
            ? cObj.criterion.trim().slice(0, 260)
            : `Requisito ${critIdx}`,
        status,
        summary:
          typeof cObj.summary === 'string' && cObj.summary.trim()
            ? cObj.summary.trim().slice(0, 700)
            : 'Sem evidência oral ancorada identificada para este requisito.',
        evidences: verifiedEvidences,
        ...(hasInformant
          ? { evidentiaryWarning: INFORMANT_EVIDENTIARY_WARNING }
          : {}),
      });
    }

    thesisMatrix.push({
      thesisKey,
      thesisTitle,
      criteria: verifiedCriteria,
    });
  }

  // 4) Scanner determinístico de incidentes processuais
  const proceduralIncidents = scanProceduralIncidents(meetings);

  const executiveOverview =
    typeof rawModelOutput.executiveOverview === 'string' &&
    rawModelOutput.executiveOverview.trim()
      ? rawModelOutput.executiveOverview.trim().slice(0, 1200)
      : `Análise cruzada concluída em ${meetings.length} audiência(s) e ${documents.length} peça(s) processual(is). Todos os achados devem ser conferidos no áudio original.`;

  const totalCriteriaWithEvidence = thesisMatrix.reduce(
    (acc, t) => acc + t.criteria.filter((c) => c.evidences.length > 0).length,
    0,
  );

  const discardedUnanchoredCount =
    discardReasons.unanchored +
    discardReasons.negationMismatch +
    discardReasons.numericMismatch +
    discardReasons.quantifierMismatch +
    discardReasons.speakerRoleMismatch +
    discardReasons.pdfUnanchored +
    discardReasons.pdfNegationMismatch +
    discardReasons.pdfNumericMismatch +
    discardReasons.pdfQuantifierMismatch +
    discardReasons.missingSegment;

  return {
    executiveOverview,
    documentContradictions,
    witnessContradictions,
    thesisMatrix,
    proceduralIncidents,
    stats: {
      meetingsAnalyzed: meetings.length,
      documentsAnalyzed: documents.length,
      totalAnchoredFindings:
        documentContradictions.length +
        witnessContradictions.length +
        totalCriteriaWithEvidence +
        proceduralIncidents.length,
      potentialConfessionsCount: documentContradictions.filter(
        (d) => d.isPotentialConfession,
      ).length,
      witnessContradictionsCount: witnessContradictions.length,
      proceduralIncidentsCount: proceduralIncidents.length,
      discardedUnanchoredCount,
      discardReasons,
    },
  };
}
