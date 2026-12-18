import {
  type EvidentiaryWeight,
  type SpeakerLabelEntry,
  type SpeakerLabelsMap,
  type SpeakerLegalRole,
} from './speaker-roles.constants.js';

export interface ForensicTranscriptSegment {
  id: string;
  startSeconds: number;
  endSeconds: number;
  speaker?: string;
  text: string;
  originalText?: string;
  editedByUserId?: string;
  editedByName?: string;
  editedAt?: string;
  humanReviewed?: boolean;
  reviewedByUserId?: string;
  reviewedByName?: string;
  reviewedAt?: string;
}

export interface SpeakerSampleSnippet {
  segmentId: string;
  startSeconds: number;
  endSeconds: number;
  text: string;
}

export interface SpeakerSampleSummary {
  speakerKey: string;
  segmentCount: number;
  totalDurationSeconds: number;
  sampleSegmentId: string;
  sampleStartSeconds: number;
  sampleEndSeconds: number;
  sampleText: string;
  fallbackSample: SpeakerSampleSnippet | null;
  label: {
    name?: string;
    role?: SpeakerLegalRole;
    evidentiaryWeight?: EvidentiaryWeight;
    notes?: string;
  } | null;
}

export interface SpeakerProgressSummary {
  totalSpeakers: number;
  labeledSpeakers: number;
}

const NOISE_ONLY_REGEX =
  /^(sim|não|nao|ok|okay|alô|alo|oi|olá|ola|tá|ta|certo|uhum|aham|ham|é|e|bom|claro|perfeito|obrigado|obrigada|oi\??|alô\??)[.!?,;\s]*$/i;

function formatSegmentId(index: number): string {
  return `S${String(index + 1).padStart(3, '0')}`;
}

export function normalizeTranscriptSegments(
  raw: unknown,
): ForensicTranscriptSegment[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const normalized: ForensicTranscriptSegment[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const obj = entry as Record<string, unknown>;
    const startSeconds = Number(obj.startSeconds);
    const endSeconds = Number(obj.endSeconds);
    const text = typeof obj.text === 'string' ? obj.text.trim() : '';
    if (
      !Number.isFinite(startSeconds) ||
      !Number.isFinite(endSeconds) ||
      !text
    ) {
      continue;
    }
    const id =
      typeof obj.id === 'string' && obj.id.trim()
        ? obj.id.trim()
        : formatSegmentId(normalized.length);
    const speaker =
      typeof obj.speaker === 'string' && obj.speaker.trim()
        ? obj.speaker.trim()
        : undefined;

    const seg: ForensicTranscriptSegment = {
      id,
      startSeconds: Math.max(0, startSeconds),
      endSeconds: Math.max(startSeconds, endSeconds),
      ...(speaker ? { speaker } : {}),
      text,
    };

    if (typeof obj.originalText === 'string' && obj.originalText.trim()) {
      seg.originalText = obj.originalText;
    }
    if (typeof obj.editedByUserId === 'string' && obj.editedByUserId.trim()) {
      seg.editedByUserId = obj.editedByUserId;
    }
    if (typeof obj.editedByName === 'string' && obj.editedByName.trim()) {
      seg.editedByName = obj.editedByName;
    }
    if (typeof obj.editedAt === 'string' && obj.editedAt.trim()) {
      seg.editedAt = obj.editedAt;
    }
    if (obj.humanReviewed === true) {
      seg.humanReviewed = true;
      if (
        typeof obj.reviewedByUserId === 'string' &&
        obj.reviewedByUserId.trim()
      ) {
        seg.reviewedByUserId = obj.reviewedByUserId;
      }
      if (typeof obj.reviewedByName === 'string' && obj.reviewedByName.trim()) {
        seg.reviewedByName = obj.reviewedByName;
      }
      if (typeof obj.reviewedAt === 'string' && obj.reviewedAt.trim()) {
        seg.reviewedAt = obj.reviewedAt;
      }
    }

    normalized.push(seg);
  }
  return normalized.length > 0 ? normalized : null;
}

function toSampleSnippet(seg: ForensicTranscriptSegment): SpeakerSampleSnippet {
  const duration = Math.max(0, seg.endSeconds - seg.startSeconds);
  const clampedEnd =
    duration > 6
      ? Number((seg.startSeconds + 6).toFixed(2))
      : seg.endSeconds;
  return {
    segmentId: seg.id,
    startSeconds: seg.startSeconds,
    endSeconds: Math.max(seg.startSeconds, clampedEnd),
    text: seg.text,
  };
}

function isIdealSample(seg: ForensicTranscriptSegment): boolean {
  const duration = Math.max(0, seg.endSeconds - seg.startSeconds);
  const cleanText = seg.text.trim();
  if (cleanText.length < 25) {
    return false;
  }
  if (NOISE_ONLY_REGEX.test(cleanText)) {
    return false;
  }
  return duration >= 3 && duration <= 12;
}

function isNonNoiseSample(seg: ForensicTranscriptSegment): boolean {
  const cleanText = seg.text.trim();
  return cleanText.length >= 15 && !NOISE_ONLY_REGEX.test(cleanText);
}

/**
 * Extrai amostras automáticas de ~5s para cada falante detectado na transcrição.
 * Prioriza o primeiro trecho limpo de 3s..12s com >= 25 caracteres (evitando "Sim", "Alô", "Ok"),
 * com fallback para o segmento mais longo daquele falante + segunda melhor amostra alternativa.
 */
export function extractSpeakerSamples(
  rawSegments: unknown,
  speakerLabels?: SpeakerLabelsMap | null,
): SpeakerSampleSummary[] {
  const segments = normalizeTranscriptSegments(rawSegments);
  if (!segments || segments.length === 0) {
    return [];
  }

  const bySpeaker = new Map<string, ForensicTranscriptSegment[]>();
  for (const seg of segments) {
    const key = seg.speaker?.trim() || 'Speaker 0';
    const list = bySpeaker.get(key) ?? [];
    list.push(seg);
    bySpeaker.set(key, list);
  }

  const samples: SpeakerSampleSummary[] = [];
  for (const [speakerKey, list] of bySpeaker.entries()) {
    let totalDurationSeconds = 0;
    for (const seg of list) {
      totalDurationSeconds += Math.max(0, seg.endSeconds - seg.startSeconds);
    }

    const idealCandidates = list.filter(isIdealSample);
    const byLengthDesc = [...list].sort((a, b) => {
      const aNonNoise = isNonNoiseSample(a) ? 1 : 0;
      const bNonNoise = isNonNoiseSample(b) ? 1 : 0;
      if (aNonNoise !== bNonNoise) return bNonNoise - aNonNoise;
      const durDiff =
        b.endSeconds - b.startSeconds - (a.endSeconds - a.startSeconds);
      if (Math.abs(durDiff) > 0.5) return durDiff;
      return b.text.length - a.text.length;
    });

    const primary = idealCandidates[0] ?? byLengthDesc[0];
    const primarySnippet = toSampleSnippet(primary);

    const secondary =
      idealCandidates.find((s) => s.id !== primary.id) ??
      byLengthDesc.find((s) => s.id !== primary.id) ??
      null;

    const currentLabel: SpeakerLabelEntry | undefined =
      speakerLabels?.[speakerKey];

    samples.push({
      speakerKey,
      segmentCount: list.length,
      totalDurationSeconds: Math.round(totalDurationSeconds),
      sampleSegmentId: primarySnippet.segmentId,
      sampleStartSeconds: primarySnippet.startSeconds,
      sampleEndSeconds: primarySnippet.endSeconds,
      sampleText: primarySnippet.text,
      fallbackSample: secondary ? toSampleSnippet(secondary) : null,
      label: currentLabel
        ? {
            ...(currentLabel.name ? { name: currentLabel.name } : {}),
            role: currentLabel.role,
            evidentiaryWeight: currentLabel.evidentiaryWeight,
            ...(currentLabel.notes ? { notes: currentLabel.notes } : {}),
          }
        : null,
    });
  }

  return samples;
}

export function computeSpeakerProgress(
  rawSegments: unknown,
  speakerLabels?: SpeakerLabelsMap | null,
): SpeakerProgressSummary {
  const samples = extractSpeakerSamples(rawSegments, speakerLabels);
  const labeledSpeakers = samples.filter((s) => Boolean(s.label?.role)).length;
  return {
    totalSpeakers: samples.length,
    labeledSpeakers,
  };
}
