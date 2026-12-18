export type CanonicalPlanCode = 'TRIAL' | 'SOLO' | 'STARTER' | 'GROWTH' | 'SCALE';
export type PaidPlanCode = 'SOLO' | 'STARTER' | 'GROWTH' | 'SCALE';
export type CreditPackKey = 'PACK_5H' | 'PACK_15H' | 'TOPUP_10H';

export interface CreditPackDefinition {
  key: CreditPackKey;
  name: string;
  subtitle: string;
  minutes: number;
  hours: number;
  priceBrl: number;
  amountCentsBrl: number;
  maxUsersSuggested: number;
  validityMonths: number;
  subscribersOnly: boolean;
  stripePriceEnvVar: string;
  highlights: string[];
}

export const CREDIT_PACK_KEYS: CreditPackKey[] = [
  'PACK_5H',
  'PACK_15H',
  'TOPUP_10H',
];

export const CREDIT_PACKS_CATALOG: Record<CreditPackKey, CreditPackDefinition> = {
  PACK_5H: {
    key: 'PACK_5H',
    name: 'Avulso 5h',
    subtitle: 'Ideal para audiências pontuais sem mensalidade',
    minutes: 300,
    hours: 5,
    priceBrl: 59,
    amountCentsBrl: 5900,
    maxUsersSuggested: 1,
    validityMonths: 12,
    subscribersOnly: false,
    stripePriceEnvVar: 'STRIPE_PRICE_PACK_5H',
    highlights: [
      '300 minutos (5h) · R$ 11,80/hora',
      'Validade de 12 meses sem expiração mensal',
      'Dossiê CNJ, PDFs por página, Análise Probatória e Exportação .docx',
    ],
  },
  PACK_15H: {
    key: 'PACK_15H',
    name: 'Pacote 15h',
    subtitle: 'Para pautas mensais irregulares ou bancas enxutas',
    minutes: 900,
    hours: 15,
    priceBrl: 149,
    amountCentsBrl: 14900,
    maxUsersSuggested: 2,
    validityMonths: 12,
    subscribersOnly: false,
    stripePriceEnvVar: 'STRIPE_PRICE_PACK_15H',
    highlights: [
      '900 minutos (15h) · R$ 9,93/hora',
      'Validade de 12 meses · até 2 usuários recomendados',
      'Segredo de Justiça (ACL) + Caderno de Prova Forense (.docx)',
    ],
  },
  TOPUP_10H: {
    key: 'TOPUP_10H',
    name: 'Recarga Assinante +10h',
    subtitle: 'Exclusivo para assinantes Escritório ou Banca em meses de pico',
    minutes: 600,
    hours: 10,
    priceBrl: 79,
    amountCentsBrl: 7900,
    maxUsersSuggested: 15,
    validityMonths: 12,
    subscribersOnly: true,
    stripePriceEnvVar: 'STRIPE_PRICE_TOPUP_10H',
    highlights: [
      '600 minutos (+10h) · R$ 7,90/hora',
      'Consumido automaticamente apenas após a franquia mensal',
      'Saldo acumulado com validade de 12 meses',
    ],
  },
};

export const OITIVA_SUBSCRIPTION_PLANS: PaidPlanCode[] = ['GROWTH', 'SCALE'];

export interface PlanFeatures {
  bot: boolean;
  calendar: boolean;
  team: boolean;
  customPlaybooks: boolean;
  coaching: boolean;
  webhooks: boolean;
  crmSync: boolean;
  enterpriseModel: boolean;
}

export interface PlanDefinition {
  code: CanonicalPlanCode;
  name: string;
  priceMonthlyBrl: number;
  popular?: boolean;
  trialDays?: number;
  maxUsers: number;
  maxMeetingsTotal?: number;
  maxMeetingMinutes?: number;
  uploadMinutesPerCycle: number;
  botMinutesPerCycle: number;
  roleplaySessionsPerCycle: number;
  defaultMonthlyCostCapBrlCents: number;
  extraBotHourPriceBrl?: number;
  features: PlanFeatures;
  highlights: string[];
}

export const TRIAL_DURATION_DAYS = 7;

export const PLAN_CATALOG: Record<CanonicalPlanCode, PlanDefinition> = {
  TRIAL: {
    code: 'TRIAL',
    name: 'Trial Gratuito (7 dias)',
    priceMonthlyBrl: 0,
    trialDays: TRIAL_DURATION_DAYS,
    maxUsers: 1,
    maxMeetingsTotal: 2,
    maxMeetingMinutes: 60,
    uploadMinutesPerCycle: 120, // 2h de audiência real
    botMinutesPerCycle: 0,
    roleplaySessionsPerCycle: 3,
    defaultMonthlyCostCapBrlCents: 1500, // R$ 15
    features: {
      bot: false,
      calendar: false,
      team: false,
      customPlaybooks: false,
      coaching: false,
      webhooks: false,
      crmSync: false,
      enterpriseModel: false,
    },
    highlights: [
      '120 min (2h) de audiência real + Processo Demo TRT-15',
      'Rotulação de depoentes, PDFs por página e Análise Probatória',
      'Exportação em Word (.docx) com quadro de supervisão humana',
    ],
  },
  SOLO: {
    code: 'SOLO',
    name: 'Solo',
    priceMonthlyBrl: 97,
    maxUsers: 1,
    uploadMinutesPerCycle: 900, // 15h
    botMinutesPerCycle: 120, // 2h
    roleplaySessionsPerCycle: 30,
    defaultMonthlyCostCapBrlCents: 5500, // R$ 55
    extraBotHourPriceBrl: 14,
    features: {
      bot: true,
      calendar: false,
      team: false,
      customPlaybooks: true,
      coaching: false,
      webhooks: false,
      crmSync: false,
      enterpriseModel: false,
    },
    highlights: [
      '1 usuário · 15h/mês Upload MP4 + 2h/mês Bot',
      'Playbooks customizados + Scorecard',
      '30 simulações/mês de Roleplay IA',
    ],
  },
  STARTER: {
    code: 'STARTER',
    name: 'Starter Equipe',
    priceMonthlyBrl: 197,
    maxUsers: 3,
    uploadMinutesPerCycle: 1500, // 25h
    botMinutesPerCycle: 600, // 10h
    roleplaySessionsPerCycle: 60,
    defaultMonthlyCostCapBrlCents: 12000, // R$ 120
    extraBotHourPriceBrl: 14,
    features: {
      bot: true,
      calendar: true,
      team: true,
      customPlaybooks: true,
      coaching: false,
      webhooks: false,
      crmSync: false,
      enterpriseModel: false,
    },
    highlights: [
      'Até 3 usuários · 25h/mês Upload + 10h/mês Bot',
      'Sincronização Google Calendar + Bot automático',
      '60 simulações/mês de Roleplay IA',
    ],
  },
  GROWTH: {
    code: 'GROWTH',
    name: 'Escritório',
    priceMonthlyBrl: 247,
    popular: true,
    maxUsers: 5,
    uploadMinutesPerCycle: 3000, // 50h/mês
    botMinutesPerCycle: 0,
    roleplaySessionsPerCycle: 150,
    defaultMonthlyCostCapBrlCents: 24000, // R$ 240
    features: {
      bot: false,
      calendar: false,
      team: true,
      customPlaybooks: true,
      coaching: true,
      webhooks: true,
      crmSync: true,
      enterpriseModel: false,
    },
    highlights: [
      'Até 5 usuários · 50h/mês de audiências (R$ 4,94/hora)',
      'Segredo de Justiça (ACL por processo) + Trilha de Auditoria',
      'Exportação .docx ilimitada + Recarga +10h por R$ 79',
    ],
  },
  SCALE: {
    code: 'SCALE',
    name: 'Banca',
    priceMonthlyBrl: 597,
    maxUsers: 15,
    uploadMinutesPerCycle: 9000, // 150h/mês
    botMinutesPerCycle: 0,
    roleplaySessionsPerCycle: 400,
    defaultMonthlyCostCapBrlCents: 55000, // R$ 550
    features: {
      bot: false,
      calendar: false,
      team: true,
      customPlaybooks: true,
      coaching: true,
      webhooks: true,
      crmSync: true,
      enterpriseModel: true,
    },
    highlights: [
      'Até 15 usuários · 150h/mês de audiências (R$ 3,98/hora)',
      'Prioridade e modelo avançado no cruzamento multi-vídeo × PDFs',
      'Segredo de Justiça completo + retenção efêmera + .docx ilimitado',
    ],
  },
};

export const PAID_PLANS_ORDER: PaidPlanCode[] = [
  'SOLO',
  'STARTER',
  'GROWTH',
  'SCALE',
];

/** Normaliza qualquer valor legado (BASIC/ENTERPRISE) para os 5 planos canônicos. */
export function normalizePlanCode(plan: string | null | undefined): CanonicalPlanCode {
  switch (String(plan ?? '').toUpperCase()) {
    case 'TRIAL':
      return 'TRIAL';
    case 'SOLO':
      return 'SOLO';
    case 'STARTER':
      return 'STARTER';
    case 'GROWTH':
    case 'BASIC':
      return 'GROWTH';
    case 'SCALE':
    case 'ENTERPRISE':
      return 'SCALE';
    default:
      return 'TRIAL';
  }
}

export function getPlanDefinition(plan: string | null | undefined): PlanDefinition {
  return PLAN_CATALOG[normalizePlanCode(plan)];
}

/**
 * Compatibilidade 100% com a Lambda AnalyzeMeetingAudio existente na AWS:
 * retorna 'ENTERPRISE' apenas para SCALE (ou ENTERPRISE legado) e 'BASIC' para os demais.
 */
export function toAwsPlanMeta(plan: string | null | undefined): 'BASIC' | 'ENTERPRISE' {
  const code = normalizePlanCode(plan);
  return code === 'SCALE' ? 'ENTERPRISE' : 'BASIC';
}
