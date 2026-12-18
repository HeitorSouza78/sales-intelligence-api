export const SPEAKER_LEGAL_ROLES = [
  'JUIZ',
  'ADVOGADO_AUTOR',
  'ADVOGADO_REU',
  'RECLAMANTE_AUTOR',
  'PREPOSTO_REU',
  'TESTEMUNHA_AUTOR',
  'TESTEMUNHA_REU',
  'INFORMANTE',
  'PERITO',
  'MINISTERIO_PUBLICO',
  'OUTRO',
] as const;

export type SpeakerLegalRole = (typeof SPEAKER_LEGAL_ROLES)[number];

export const EVIDENTIARY_WEIGHTS = [
  'CONFESSION_CAPABLE',
  'STANDARD_WITNESS',
  'REDUCED',
  'TECHNICAL',
  'NEUTRAL',
] as const;

export type EvidentiaryWeight = (typeof EVIDENTIARY_WEIGHTS)[number];

export interface SpeakerRoleMeta {
  role: SpeakerLegalRole;
  evidentiaryWeight: EvidentiaryWeight;
  labelTrabalhista: string;
  labelCivel: string;
  weightLabel: string;
}

export const SPEAKER_ROLE_TAXONOMY: Record<SpeakerLegalRole, SpeakerRoleMeta> =
  {
    JUIZ: {
      role: 'JUIZ',
      evidentiaryWeight: 'NEUTRAL',
      labelTrabalhista: 'Juiz / Magistrado',
      labelCivel: 'Juiz / Magistrado',
      weightLabel: 'Condução / Juízo',
    },
    ADVOGADO_AUTOR: {
      role: 'ADVOGADO_AUTOR',
      evidentiaryWeight: 'NEUTRAL',
      labelTrabalhista: 'Advogado do Reclamante',
      labelCivel: 'Advogado do Autor',
      weightLabel: 'Condução / Juízo',
    },
    ADVOGADO_REU: {
      role: 'ADVOGADO_REU',
      evidentiaryWeight: 'NEUTRAL',
      labelTrabalhista: 'Advogado da Reclamada',
      labelCivel: 'Advogado do Réu',
      weightLabel: 'Condução / Juízo',
    },
    RECLAMANTE_AUTOR: {
      role: 'RECLAMANTE_AUTOR',
      evidentiaryWeight: 'CONFESSION_CAPABLE',
      labelTrabalhista: 'Reclamante (Depoimento Pessoal)',
      labelCivel: 'Autor (Depoimento Pessoal)',
      weightLabel: 'Sujeito a Confissão',
    },
    PREPOSTO_REU: {
      role: 'PREPOSTO_REU',
      evidentiaryWeight: 'CONFESSION_CAPABLE',
      labelTrabalhista: 'Preposto da Reclamada',
      labelCivel: 'Réu / Representante Legal',
      weightLabel: 'Sujeito a Confissão',
    },
    TESTEMUNHA_AUTOR: {
      role: 'TESTEMUNHA_AUTOR',
      evidentiaryWeight: 'STANDARD_WITNESS',
      labelTrabalhista: 'Testemunha do Reclamante',
      labelCivel: 'Testemunha do Autor',
      weightLabel: 'Testemunha Compromissada',
    },
    TESTEMUNHA_REU: {
      role: 'TESTEMUNHA_REU',
      evidentiaryWeight: 'STANDARD_WITNESS',
      labelTrabalhista: 'Testemunha da Reclamada',
      labelCivel: 'Testemunha do Réu',
      weightLabel: 'Testemunha Compromissada',
    },
    INFORMANTE: {
      role: 'INFORMANTE',
      evidentiaryWeight: 'REDUCED',
      labelTrabalhista: 'Informante / Contraditada',
      labelCivel: 'Informante / Contraditada',
      weightLabel: 'Peso Reduzido (Informante)',
    },
    PERITO: {
      role: 'PERITO',
      evidentiaryWeight: 'TECHNICAL',
      labelTrabalhista: 'Perito / Assistente Técnico',
      labelCivel: 'Perito / Assistente Técnico',
      weightLabel: 'Prova Técnica (Perito)',
    },
    MINISTERIO_PUBLICO: {
      role: 'MINISTERIO_PUBLICO',
      evidentiaryWeight: 'NEUTRAL',
      labelTrabalhista: 'Ministério Público do Trabalho',
      labelCivel: 'Ministério Público',
      weightLabel: 'Condução / Juízo',
    },
    OUTRO: {
      role: 'OUTRO',
      evidentiaryWeight: 'NEUTRAL',
      labelTrabalhista: 'Outro participante',
      labelCivel: 'Outro participante',
      weightLabel: 'Condução / Juízo',
    },
  };

export function isValidSpeakerLegalRole(
  value: unknown,
): value is SpeakerLegalRole {
  return (
    typeof value === 'string' &&
    (SPEAKER_LEGAL_ROLES as readonly string[]).includes(value)
  );
}

export function deriveEvidentiaryWeight(
  role: SpeakerLegalRole,
): EvidentiaryWeight {
  return SPEAKER_ROLE_TAXONOMY[role].evidentiaryWeight;
}

export interface SpeakerLabelEntry {
  name?: string;
  role: SpeakerLegalRole;
  evidentiaryWeight: EvidentiaryWeight;
  notes?: string;
}

export type SpeakerLabelsMap = Record<string, SpeakerLabelEntry>;

export function parseSpeakerLabels(raw: unknown): SpeakerLabelsMap | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const result: SpeakerLabelsMap = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!key.trim() || !val || typeof val !== 'object' || Array.isArray(val)) {
      continue;
    }
    const rec = val as Record<string, unknown>;
    if (!isValidSpeakerLegalRole(rec.role)) {
      continue;
    }
    const name =
      typeof rec.name === 'string' && rec.name.trim()
        ? rec.name.trim().slice(0, 120)
        : undefined;
    const notes =
      typeof rec.notes === 'string' && rec.notes.trim()
        ? rec.notes.trim().slice(0, 240)
        : undefined;
    result[key] = {
      ...(name ? { name } : {}),
      role: rec.role,
      evidentiaryWeight: deriveEvidentiaryWeight(rec.role),
      ...(notes ? { notes } : {}),
    };
  }
  return Object.keys(result).length > 0 ? result : null;
}

export function formatSpeakerChunkPrefix(
  entry: SpeakerLabelEntry,
  legalArea?: string | null,
): string {
  const meta = SPEAKER_ROLE_TAXONOMY[entry.role];
  const roleLabel =
    legalArea === 'CIVEL' ? meta.labelCivel : meta.labelTrabalhista;
  const namePart = entry.name ? ` - ${entry.name}` : '';
  const weightSuffix =
    entry.evidentiaryWeight === 'CONFESSION_CAPABLE'
      ? ' (Sujeito a Confissão)'
      : entry.evidentiaryWeight === 'REDUCED'
        ? ' (Peso Reduzido)'
        : '';
  return `[${roleLabel}${namePart}${weightSuffix}]`;
}
