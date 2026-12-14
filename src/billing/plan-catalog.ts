export type CanonicalPlanCode = 'TRIAL' | 'SOLO' | 'STARTER' | 'GROWTH' | 'SCALE';
export type PaidPlanCode = 'SOLO' | 'STARTER' | 'GROWTH' | 'SCALE';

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
    maxMeetingMinutes: 45,
    uploadMinutesPerCycle: 90,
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
      'Até 2 reuniões analisadas (máx. 45 min cada)',
      'Upload manual MP4 + Motor Comercial V2',
      '3 simulações de Roleplay com IA',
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
    name: 'Growth',
    priceMonthlyBrl: 397,
    popular: true,
    maxUsers: 7,
    uploadMinutesPerCycle: 3000, // 50h
    botMinutesPerCycle: 1500, // 25h
    roleplaySessionsPerCycle: 150,
    defaultMonthlyCostCapBrlCents: 24000, // R$ 240
    extraBotHourPriceBrl: 14,
    features: {
      bot: true,
      calendar: true,
      team: true,
      customPlaybooks: true,
      coaching: true,
      webhooks: true,
      crmSync: true,
      enterpriseModel: false,
    },
    highlights: [
      'Até 7 usuários · 50h/mês Upload + 25h/mês Bot',
      'Dashboard de Coaching da Equipe + Outbound Webhooks',
      '150 simulações/mês de Roleplay IA',
    ],
  },
  SCALE: {
    code: 'SCALE',
    name: 'Scale',
    priceMonthlyBrl: 997,
    maxUsers: 15,
    uploadMinutesPerCycle: 7200, // 120h
    botMinutesPerCycle: 2400, // 40h
    roleplaySessionsPerCycle: 400,
    defaultMonthlyCostCapBrlCents: 55000, // R$ 550
    extraBotHourPriceBrl: 14,
    features: {
      bot: true,
      calendar: true,
      team: true,
      customPlaybooks: true,
      coaching: true,
      webhooks: true,
      crmSync: true,
      enterpriseModel: true,
    },
    highlights: [
      'Até 15 usuários · 120h/mês Upload + 40h/mês Bot',
      'IA Enterprise (Claude Sonnet 4.5) no Bedrock',
      'Hora extra de Bot: R$ 14/h · 400 Roleplays/mês',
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
