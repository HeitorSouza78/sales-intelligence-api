import { CaseDocumentType } from '@prisma/client';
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

export const INFORMANT_EVIDENTIARY_WARNING =
  'Envolve depoimento de Informante (peso probatório reduzido) — recomenda-se reforço documental.';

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

export interface VerifiedVideoQuote {
  anchored: boolean;
  meetingId: string;
  hearingLabel: string;
  segmentIds: string[];
  startSeconds: number;
  endSeconds: number;
  verbatimQuote: string;
  speakerKey: string;
  speakerName?: string;
  speakerRole?: SpeakerLegalRole;
  evidentiaryWeight: EvidentiaryWeight;
}

export interface VerifiedDocumentContradiction {
  id: string;
  contradictionType:
    | 'POSSIVEL_CONFISSAO'
    | 'CONTRADICAO_PECA'
    | 'ADMISSAO_FAVORAVEL';
  isPotentialConfession: boolean;
  severity: 'ALTA' | 'MEDIA' | 'BAIXA';
  explanation: string;
  videoQuote: VerifiedVideoQuote;
  documentId: string;
  documentTitle: string;
  docType: string;
  documentPage: number;
  documentExcerpt: string;
  documentAnchored: boolean;
  evidentiaryWarning?: string;
}

export interface VerifiedWitnessContradiction {
  id: string;
  topic: string;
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
  };
}

export function normalizeLegalText(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeNormalized(input: string): string[] {
  const norm = normalizeLegalText(input);
  if (!norm) return [];
  return norm.split(' ').filter((tok) => tok.length >= 2);
}

function tokenOverlapRatio(quote: string, windowText: string): number {
  const quoteTokens = tokenizeNormalized(quote);
  if (quoteTokens.length === 0) return 0;
  const normQuote = normalizeLegalText(quote);
  const normWindow = normalizeLegalText(windowText);
  if (normQuote.length >= 12 && normWindow.includes(normQuote)) {
    return 1;
  }
  const windowSet = new Set(tokenizeNormalized(windowText));
  let matched = 0;
  for (const tok of quoteTokens) {
    if (windowSet.has(tok)) matched += 1;
  }
  return matched / quoteTokens.length;
}

export function verifyVideoQuote(
  meeting: VerifierMeetingInput,
  rawSegmentIds: unknown,
  rawVerbatimQuote: unknown,
): VerifiedVideoQuote | null {
  const segments = normalizeTranscriptSegments(meeting.transcriptSegments);
  if (!segments || segments.length === 0) return null;

  const verbatimQuote =
    typeof rawVerbatimQuote === 'string' ? rawVerbatimQuote.trim() : '';
  if (!verbatimQuote) return null;

  const requestedIds = Array.isArray(rawSegmentIds)
    ? rawSegmentIds
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter(Boolean)
    : [];
  if (requestedIds.length === 0) return null;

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
  if (matchedIndices.length === 0) return null;

  const minIdx = Math.max(0, Math.min(...matchedIndices) - 1);
  const maxIdx = Math.min(segments.length - 1, Math.max(...matchedIndices) + 1);
  const windowText = segments
    .slice(minIdx, maxIdx + 1)
    .map((s) => s.text)
    .join(' ');

  const ratio = tokenOverlapRatio(verbatimQuote, windowText);
  if (ratio < 0.7) {
    return null;
  }

  const primarySeg: ForensicTranscriptSegment =
    segments[Math.min(...matchedIndices)];
  const lastSeg: ForensicTranscriptSegment =
    segments[Math.max(...matchedIndices)];
  const speakerKey = primarySeg.speaker?.trim() || 'Speaker 0';
  const labels: SpeakerLabelsMap | null = parseSpeakerLabels(
    meeting.speakerLabels,
  );
  const label = labels?.[speakerKey];

  return {
    anchored: true,
    meetingId: meeting.id,
    hearingLabel: meeting.hearingLabel?.trim() || meeting.title,
    segmentIds: Array.from(
      new Set(matchedIndices.map((i) => segments[i].id)),
    ),
    startSeconds: Math.max(0, Math.floor(primarySeg.startSeconds)),
    endSeconds: Math.max(
      Math.floor(primarySeg.startSeconds),
      Math.ceil(lastSeg.endSeconds),
    ),
    verbatimQuote,
    speakerKey,
    ...(label?.name ? { speakerName: label.name } : {}),
    ...(label?.role ? { speakerRole: label.role } : {}),
    evidentiaryWeight: label?.evidentiaryWeight ?? 'NEUTRAL',
  };
}

export function extractPageTextFromDocument(
  extractedText: string | null | undefined,
  pageNumber: number,
): string {
  if (!extractedText) return '';
  const regex = /\[\[PAGE:(\d+)\]\]\s*([\s\S]*?)(?=\[\[PAGE:\d+\]\]|$)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(extractedText)) !== null) {
    if (Number(match[1]) === pageNumber) {
      return match[2].trim();
    }
  }
  return extractedText;
}

export function verifyDocumentQuote(
  document: VerifierDocumentInput,
  pageNumber: number,
  excerpt: string,
): { documentAnchored: boolean } {
  const cleanExcerpt = excerpt.trim();
  if (!cleanExcerpt || !document.extractedText) {
    return { documentAnchored: false };
  }
  const safePage = Math.max(1, Math.floor(pageNumber || 1));
  const pageText = extractPageTextFromDocument(
    document.extractedText,
    safePage,
  );
  if (!pageText) return { documentAnchored: false };
  const ratio = tokenOverlapRatio(cleanExcerpt, pageText);
  return { documentAnchored: ratio >= 0.6 };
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

  let discardedUnanchoredCount = 0;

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
      discardedUnanchoredCount += 1;
      continue;
    }
    const videoQuote = verifyVideoQuote(
      meeting,
      obj.segmentIds,
      obj.verbatimQuote,
    );
    if (!videoQuote) {
      discardedUnanchoredCount += 1;
      continue;
    }

    const doc =
      typeof obj.documentId === 'string'
        ? docById.get(obj.documentId.trim())
        : undefined;
    if (!doc) {
      discardedUnanchoredCount += 1;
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
    const { documentAnchored } = verifyDocumentQuote(
      doc,
      documentPage,
      documentExcerpt,
    );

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

    const explanation =
      typeof obj.explanation === 'string' && obj.explanation.trim()
        ? obj.explanation.trim().slice(0, 900)
        : 'Divergência identificada entre o depoimento oral e a peça processual.';

    documentContradictions.push({
      id: `doc_${docSeq++}`,
      contradictionType,
      isPotentialConfession: isConfession,
      severity: isConfession ? 'ALTA' : normalizeSeverity(obj.severity),
      explanation,
      videoQuote,
      documentId: doc.id,
      documentTitle: doc.title,
      docType: String(doc.docType),
      documentPage,
      documentExcerpt,
      documentAnchored,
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
      discardedUnanchoredCount += 1;
      continue;
    }
    const meetingA = resolveMeeting(rawA.meetingId);
    const meetingB = resolveMeeting(rawB.meetingId);
    if (!meetingA || !meetingB) {
      discardedUnanchoredCount += 1;
      continue;
    }
    const quoteA = verifyVideoQuote(
      meetingA,
      rawA.segmentIds,
      rawA.verbatimQuote,
    );
    const quoteB = verifyVideoQuote(
      meetingB,
      rawB.segmentIds,
      rawB.verbatimQuote,
    );
    if (!quoteA || !quoteB) {
      discardedUnanchoredCount += 1;
      continue;
    }

    const involvesInformant =
      quoteA.evidentiaryWeight === 'REDUCED' ||
      quoteB.evidentiaryWeight === 'REDUCED';

    witnessContradictions.push({
      id: `wit_${witSeq++}`,
      topic:
        typeof obj.topic === 'string' && obj.topic.trim()
          ? obj.topic.trim().slice(0, 180)
          : 'Divergência fática entre depoimentos',
      severity: normalizeSeverity(obj.severity),
      explanation:
        typeof obj.explanation === 'string' && obj.explanation.trim()
          ? obj.explanation.trim().slice(0, 900)
          : 'Depoentes apresentaram versões conflitantes sobre o mesmo fato.',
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
          discardedUnanchoredCount += 1;
          continue;
        }
        const quote = verifyVideoQuote(
          evMeeting,
          evObj.segmentIds,
          evObj.verbatimQuote,
        );
        if (!quote) {
          discardedUnanchoredCount += 1;
          continue;
        }
        verifiedEvidences.push(quote);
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

      // Guardrail: se todas as evidências foram descartadas, nunca afirmar PROVADO/POSSIVEL_CONFISSAO sem fala ancorada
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
    },
  };
}
