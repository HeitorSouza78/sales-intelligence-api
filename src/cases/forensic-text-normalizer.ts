import type { SpeakerLegalRole } from './speaker-roles.constants.js';

export const NEGATION_MARKERS = new Set([
  'nao',
  'nunca',
  'jamais',
  'nem',
  'sem',
  'nenhum',
  'nenhuma',
  'nada',
  'ninguem',
  'tampouco',
]);

const UNITS_PT: Record<string, number> = {
  zero: 0,
  um: 1,
  uma: 1,
  dois: 2,
  duas: 2,
  tres: 3,
  quatro: 4,
  cinco: 5,
  seis: 6,
  sete: 7,
  oito: 8,
  nove: 9,
  dez: 10,
  onze: 11,
  doze: 12,
  treze: 13,
  catorze: 14,
  quatorze: 14,
  quinze: 15,
  dezesseis: 16,
  dezessete: 17,
  dezoito: 18,
  dezenove: 19,
};

const TENS_PT: Record<string, number> = {
  vinte: 20,
  trinta: 30,
  quarenta: 40,
  cinquenta: 50,
  sessenta: 60,
  setenta: 70,
  oitenta: 80,
  noventa: 90,
};

const HUNDREDS_PT: Record<string, number> = {
  cem: 100,
  cento: 100,
  duzentos: 200,
  duzentas: 200,
  trezentos: 300,
  trezentas: 300,
  quatrocentos: 400,
  quatrocentas: 400,
  quinhentos: 500,
  quinhentas: 500,
  seiscentos: 600,
  seiscentas: 600,
  setecentos: 700,
  setecentas: 700,
  oitocentos: 800,
  oitocentas: 800,
  novecentos: 900,
  novecentas: 900,
};

const QUANTIFIER_OPPOSING_GROUPS: Array<{
  name: string;
  poleA: RegExp[];
  poleB: RegExp[];
}> = [
  {
    name: 'FREQUENCY',
    poleA: [
      /\bsempre\b/,
      /\btodo\s+dia\b/,
      /\btodos\s+os\s+dias\b/,
      /\bdiariamente\b/,
      /\bininterruptamente\b/,
    ],
    poleB: [
      /\bas\s+vezes\b/,
      /\braramente\b/,
      /\beventualmente\b/,
      /\bde\s+vez\s+em\s+quando\b/,
      /\bpoucas\s+vezes\b/,
      /\besporadicamente\b/,
      /\bquase\s+nunca\b/,
    ],
  },
  {
    name: 'COMPARISON',
    poleA: [
      /\bmais\s+de\b/,
      /\bacima\s+de\b/,
      /\bsuperior\s+a\b/,
      /\bpelo\s+menos\b/,
      /\bno\s+minimo\b/,
    ],
    poleB: [
      /\bmenos\s+de\b/,
      /\babaixo\s+de\b/,
      /\binferior\s+a\b/,
      /\bno\s+maximo\b/,
      /\bate\s+no\s+maximo\b/,
    ],
  },
  {
    name: 'UNIVERSALITY',
    poleA: [
      /\btodos\b/,
      /\btodas\b/,
      /\bintegral\b/,
      /\bintegralmente\b/,
      /\btotalmente\b/,
      /\binteiro\b/,
      /\binteira\b/,
    ],
    poleB: [
      /\balguns\b/,
      /\balgumas\b/,
      /\bparte\b/,
      /\bparcialmente\b/,
      /\bmetade\b/,
      /\bpoucos\b/,
      /\bpoucas\b/,
    ],
  },
];

export function stripAccentsLower(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

/**
 * Converte números por extenso em português (0..1000) e expressões temporais comuns
 * para forma numérica canônica, garantindo equivalência exata entre:
 * - "vinte minutos" <-> "20 minutos"
 * - "meia hora" / "meia-hora" <-> "30 minutos"
 * - "uma hora" <-> "60 minutos" / "1 hora"
 * - "dezenove e trinta" <-> "19h30" <-> "19:30"
 * - "18h00" <-> "18h" <-> "18:00"
 */
export function canonicalizePortugueseNumbersAndTimes(input: string): string {
  let s = stripAccentsLower(input);

  // Expressões temporais compostas antes de converter cardinais isolados
  s = s.replace(/\bmeia[\s-]+hora\b/g, '30 minutos');
  s = s.replace(/\buma\s+hora\s+e\s+meia\b/g, '90 minutos');
  s = s.replace(/\bduas\s+horas\s+e\s+meia\b/g, '150 minutos');

  // Horários por extenso: "dezenove e trinta", "dezoito e quinze", "oito e meia"
  const hourWords = Object.keys(UNITS_PT)
    .concat(['vinte'])
    .join('|');
  const minWords = Object.keys(UNITS_PT)
    .concat(Object.keys(TENS_PT))
    .concat(['meia'])
    .join('|');
  const spokenTimeRe = new RegExp(
    `\\b(${hourWords})\\s+(?:horas?\\s+)?e\\s+(${minWords})\\b`,
    'g',
  );
  s = s.replace(spokenTimeRe, (full, hWord: string, mWord: string) => {
    const h = hWord === 'vinte' ? 20 : UNITS_PT[hWord];
    const m =
      mWord === 'meia'
        ? 30
        : (UNITS_PT[mWord] ?? TENS_PT[mWord] ?? undefined);
    // Só converte se parecer horário plausível (ex.: 19 e 30, 8 e meia)
    // Não converter dezenas compostas como "vinte e cinco" (tratadas abaixo)
    if (hWord === 'vinte' && mWord !== 'meia' && (m ?? 0) < 10) {
      return full;
    }
    if (h !== undefined && m !== undefined && h <= 23 && m <= 59) {
      return `${h}h${String(m).padStart(2, '0')}`;
    }
    return full;
  });

  // Dezenas compostas: "vinte e cinco" -> "25", "trinta e dois" -> "32"
  const tensKeys = Object.keys(TENS_PT).join('|');
  const singleUnits = 'um|uma|dois|duas|tres|quatro|cinco|seis|sete|oito|nove';
  const compoundTensRe = new RegExp(
    `\\b(${tensKeys})\\s+e\\s+(${singleUnits})\\b`,
    'g',
  );
  s = s.replace(compoundTensRe, (_, t: string, u: string) => {
    return String(TENS_PT[t] + UNITS_PT[u]);
  });

  // Centenas compostas: "cento e vinte" -> "120", "duzentos e cinquenta" -> "250"
  const hundredsKeys = Object.keys(HUNDREDS_PT).join('|');
  const compoundHundredsRe = new RegExp(
    `\\b(${hundredsKeys})\\s+e\\s+(\\d{1,2}|${tensKeys}|${Object.keys(UNITS_PT).join('|')})\\b`,
    'g',
  );
  s = s.replace(compoundHundredsRe, (_, h: string, rem: string) => {
    const remVal = /^\d+$/.test(rem)
      ? Number(rem)
      : (TENS_PT[rem] ?? UNITS_PT[rem] ?? 0);
    return String(HUNDREDS_PT[h] + remVal);
  });

  // Cardinais simples (evita converter artigo indefinido "um"/"uma" quando NÃO seguido de unidade de medida/tempo/moeda)
  const measuredOneRe =
    /\b(um|uma)\s+(hora|horas|minuto|minutos|min|segundo|segundos|dia|dias|mes|meses|ano|anos|semana|semanas|real|reais|salario|salarios|vez|vezes|por cento)\b/g;
  s = s.replace(measuredOneRe, (_, _one: string, unit: string) => `1 ${unit}`);

  // Demais cardinais (0, 2..19, dezenas, centenas, mil)
  const safeWordMap: Record<string, number> = {
    ...UNITS_PT,
    ...TENS_PT,
    ...HUNDREDS_PT,
    mil: 1000,
  };
  delete safeWordMap.um;
  delete safeWordMap.uma;
  const wordNumRe = new RegExp(`\\b(${Object.keys(safeWordMap).join('|')})\\b`, 'g');
  s = s.replace(wordNumRe, (_, w: string) => String(safeWordMap[w]));

  // Equivalência de abreviações de minutos/horas
  s = s.replace(/\b(\d+)\s*min(?:uto|utos)?\b/g, '$1 minutos');
  s = s.replace(/\b1\s+hora\b/g, '60 minutos');
  s = s.replace(/\b2\s+horas\b/g, '120 minutos');

  // Normaliza horários HH:MM / HHhMM / HHh00 -> HH:MM (ex.: 18h00 -> 18h, 19:30 -> 19h30)
  s = s.replace(/\b(\d{1,2})\s*[:h]\s*00\b/g, '$1h');
  s = s.replace(/\b(\d{1,2})\s*[:h]\s*(\d{2})\b/g, '$1h$2');

  return s;
}

export function normalizeLegalText(input: string): string {
  return stripAccentsLower(input)
    .replace(/\b(\d{1,2})\s*[:h]\s*(\d{2})\b/g, '$1h$2')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeForContiguousMatching(input: string): string {
  return canonicalizePortugueseNumbersAndTimes(input)
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extrai números, horários e durações de forma normalizada (incluindo números por extenso).
 * Ex.:
 *  - "vinte minutos" e "20 minutos" -> ["20"]
 *  - "meia hora" e "30 minutos" -> ["30"]
 *  - "uma hora" e "60 minutos" -> ["60"]
 *  - "19h30", "19:30", "dezenove e trinta" -> ["19:30"]
 *  - "18h00", "18:00", "18h" -> ["18h"]
 *  - "1.500" -> ["1500"], "100%" -> ["100%"]
 */
export function extractNormalizedNumericTokens(raw: string): string[] {
  const canon = canonicalizePortugueseNumbersAndTimes(raw);

  // Converte "as 18 horas" / "ate as 20 horas" -> "18h" / "20h" para parear com "18h00" / "20:00"
  const clockAdjusted = canon.replace(
    /\b(?:as|das|ate\s+as|pelas)\s+(\d{1,2})\s+horas?\b/g,
    '$1h',
  );

  const matches =
    clockAdjusted.match(
      /\b\d{1,2}\s*(?:h|:)\s*\d{2}\b|\b\d{1,2}h\b|\b\d+(?:[.,]\d+)*%?/g,
    ) ?? [];

  const normalized: string[] = [];
  for (const m of matches) {
    const compact = m.replace(/\s+/g, '');
    // Horário 19h30 ou 19:30 -> "19:30" (e 18h00 / 18:00 -> "18h")
    const hm = compact.match(/^(\d{1,2})(?:h|:)(\d{2})$/);
    if (hm) {
      if (hm[2] === '00') {
        normalized.push(`${Number(hm[1])}h`);
      } else {
        normalized.push(`${Number(hm[1])}:${hm[2]}`);
      }
      continue;
    }
    // Horário fechado 18h -> "18h"
    const hOnly = compact.match(/^(\d{1,2})h$/);
    if (hOnly) {
      normalized.push(`${Number(hOnly[1])}h`);
      continue;
    }
    // Percentual
    if (compact.endsWith('%')) {
      const numPart = compact.slice(0, -1).replace(/\.(?=\d{3}\b)/g, '');
      normalized.push(`${numPart}%`);
      continue;
    }
    // Número comum (remove separador de milhar ponto)
    const cleanNum = compact.replace(/\.(?=\d{3}\b)/g, '').replace(',', '.');
    normalized.push(cleanNum);
  }
  return normalized;
}

/**
 * Detecta inversão de quantificadores entre a citação gerada pela IA e a janela real.
 * Ex.: janela real diz "às vezes ficava até mais tarde" e citação diz "sempre ficava até mais tarde" -> true.
 */
export function hasQuantifierInversion(
  quoteRaw: string,
  realWindowRaw: string,
): boolean {
  const normQuote = normalizeLegalText(quoteRaw);
  const normReal = normalizeLegalText(realWindowRaw);
  if (!normQuote || !normReal) return false;

  for (const group of QUANTIFIER_OPPOSING_GROUPS) {
    const quoteHasA = group.poleA.some((re) => re.test(normQuote));
    const quoteHasB = group.poleB.some((re) => re.test(normQuote));
    const realHasA = group.poleA.some((re) => re.test(normReal));
    const realHasB = group.poleB.some((re) => re.test(normReal));

    // Citação usa polo A enquanto trecho real só usa polo B (inversão)
    if (quoteHasA && !quoteHasB && realHasB && !realHasA) {
      return true;
    }
    // Citação usa polo B enquanto trecho real só usa polo A (inversão)
    if (quoteHasB && !quoteHasA && realHasA && !realHasB) {
      return true;
    }
  }

  return false;
}

const ATTRIBUTION_VERBS =
  '(?:admitiu|confessou|afirmou|declarou|disse|confirmou|relatou|negou|reconheceu|mencionou|determinou|indeferiu|sustentou|informou|alegou)';

/**
 * Valida coerência entre o papel jurídico real do falante no segmento (speakerRole)
 * e a atribuição feita pela IA no texto explicativo (explanation/summary).
 */
export function hasSpeakerRoleMismatch(
  explanationText: string | null | undefined,
  actualSpeakerRole?: SpeakerLegalRole,
): boolean {
  if (!explanationText || !actualSpeakerRole) return false;
  const norm = normalizeLegalText(explanationText);
  if (!norm) return false;

  const attributesToPreposto = new RegExp(
    `\\b(?:o\\s+)?preposto\\s+${ATTRIBUTION_VERBS}\\b`,
  ).test(norm);
  const attributesToReclamanteConfession = new RegExp(
    `\\b(?:o\\s+|a\\s+)?(?:reclamante|autor|autora)\\s+(?:confessou|admitiu)\\b`,
  ).test(norm);
  const attributesToJuiz = new RegExp(
    `\\b(?:o\\s+|a\\s+)?(?:juiz|juiza|magistrado|magistrada)\\s+${ATTRIBUTION_VERBS}\\b`,
  ).test(norm);
  const attributesToWitness = new RegExp(
    `\\b(?:a\\s+)?(?:testemunha|informante)\\s+${ATTRIBUTION_VERBS}\\b`,
  ).test(norm);

  const isNonConfessionRole =
    actualSpeakerRole === 'TESTEMUNHA_AUTOR' ||
    actualSpeakerRole === 'TESTEMUNHA_REU' ||
    actualSpeakerRole === 'INFORMANTE' ||
    actualSpeakerRole === 'JUIZ' ||
    actualSpeakerRole === 'ADVOGADO_AUTOR' ||
    actualSpeakerRole === 'ADVOGADO_REU' ||
    actualSpeakerRole === 'PERITO';

  // Atribuiu declaração ao preposto quando o falante real não é PREPOSTO_REU
  if (attributesToPreposto && actualSpeakerRole !== 'PREPOSTO_REU') {
    return true;
  }

  // Atribuiu confissão/admissão ao reclamante/autor quando o falante real não é parte autora
  if (attributesToReclamanteConfession && isNonConfessionRole) {
    return true;
  }

  // Atribuiu fala ao juiz/magistrado quando o falante real não é JUIZ
  if (attributesToJuiz && actualSpeakerRole !== 'JUIZ') {
    return true;
  }

  // Falante real é JUIZ mas explicação atribui a testemunha/informante ou preposto
  if (actualSpeakerRole === 'JUIZ' && (attributesToWitness || attributesToPreposto)) {
    return true;
  }

  return false;
}
