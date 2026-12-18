import { LegalArea } from '@prisma/client';

export interface LegalThesisTemplate {
  key: string;
  title: string;
  area: LegalArea;
  summary: string;
  criteria: string[];
}

export const LEGAL_THESES_CATALOG: LegalThesisTemplate[] = [
  // ─── Trabalhista (5 teses) ───
  {
    key: 'TRAB_HORAS_EXTRAS',
    title: 'Horas Extras & Intervalo Intrajornada',
    area: LegalArea.TRABALHISTA,
    summary:
      'Apuração de jornada extraordinária habitual, controle de ponto britânico ou "por fora", supressão de almoço e cargo de confiança (art. 62, II, CLT).',
    criteria: [
      'Controle de jornada efetivo, marcação britânica ou horas trabalhadas "por fora" do registro',
      'Habitualidade e horários reais de entrada, saída e trabalho em fins de semana/feriados',
      'Usufruto ou supressão parcial/total do intervalo intrajornada (almoço/descanso)',
      'Enquadramento ou descaracterização de cargo de confiança / poderes de mando e gestão (art. 62, II, CLT)',
    ],
  },
  {
    key: 'TRAB_VINCULO',
    title: 'Vínculo Empregatício (Art. 3º CLT)',
    area: LegalArea.TRABALHISTA,
    summary:
      'Verificação dos requisitos fático-jurídicos da relação de emprego na prestação de serviços.',
    criteria: [
      'Pessoalidade (impossibilidade de substituição livre por terceiros)',
      'Habitualidade / não eventualidade (dias fixos e continuidade da prestação)',
      'Subordinação jurídica (ordens diretas, cobrança de metas, controle de rotina e punições)',
      'Onerosidade (pagamento fixo/periódico, comissões ou remuneração direta pelo serviço)',
    ],
  },
  {
    key: 'TRAB_ASSEDIO_MORAL',
    title: 'Assédio Moral / Dano Moral',
    area: LegalArea.TRABALHISTA,
    summary:
      'Caracterização de conduta abusiva reiterada, humilhação pública, ciência da empresa e dano extrapatrimonial.',
    criteria: [
      'Conduta abusiva reiterada, ameaças, xingamentos ou exposição humilhante perante colegas',
      'Identificação clara do agressor / superior hierárquico e contexto dos episódios',
      'Impacto emocional ou constrangimento presenciado por testemunhas no ambiente de trabalho',
      'Ciência, tolerância ou omissão da empresa após reclamações ou relatos internos',
    ],
  },
  {
    key: 'TRAB_INSALUBRIDADE_PERICULOSIDADE',
    title: 'Insalubridade / Periculosidade & EPIs',
    area: LegalArea.TRABALHISTA,
    summary:
      'Exposição a agentes nocivos ou área de risco e efetividade do fornecimento/fiscalização de EPIs.',
    criteria: [
      'Exposição efetiva a agente nocivo (ruído, químico, biológico, calor) ou área de risco (inflamáveis/eletricidade)',
      'Frequência e tempo de exposição habitual ou intermitente durante a jornada',
      'Fornecimento regular, substituição periódica e fiscalização real do uso de EPIs pela empresa',
      'Divergências fáticas sobre o local real de trabalho ou atividades desempenhadas',
    ],
  },
  {
    key: 'TRAB_EQUIPARACAO',
    title: 'Equiparação Salarial (Art. 461 CLT)',
    area: LegalArea.TRABALHISTA,
    summary:
      'Identidade real de funções com paradigma, produtividade, perfeição técnica e simultaneidade.',
    criteria: [
      'Identidade real de tarefas e responsabilidades entre reclamante e paradigma',
      'Mesma perfeição técnica e produtividade no desempenho das atividades',
      'Simultaneidade na prestação de serviços e trabalho no mesmo estabelecimento',
      'Diferença de tempo na função e no emprego compatível com o art. 461 da CLT',
    ],
  },

  // ─── Cível (2 teses) ───
  {
    key: 'CIVEL_INADIMPLEMENTO',
    title: 'Inadimplemento Contratual & Responsabilidade',
    area: LegalArea.CIVEL,
    summary:
      'Prova da existência do pacto, cumprimento pela parte autora, descumprimento/mora da ré e prejuízo.',
    criteria: [
      'Existência, termos essenciais e obrigações assumidas no contrato ou tratativa',
      'Cumprimento regular das obrigações pela parte autora (exceção do contrato não cumprido)',
      'Falha, atraso injustificado ou recusa de cumprimento pela parte ré',
      'Prejuízo concreto, extensão dos danos materiais e nexo de causalidade',
    ],
  },
  {
    key: 'CIVEL_DANO_MORAL_CDC',
    title: 'Dano Moral & Relação de Consumo (CDC)',
    area: LegalArea.CIVEL,
    summary:
      'Falha na prestação de serviço/vício, frustração administrativa, extensão do abalo e excludentes.',
    criteria: [
      'Falha na prestação do serviço, cobrança indevida ou vício do produto',
      'Tentativas frustradas de solução administrativa e descaso do fornecedor',
      'Extensão do transtorno/abalo que ultrapassa o mero aborrecimento cotidiano',
      'Alegação ou afastamento de culpa exclusiva do consumidor ou de terceiro (art. 14 §3º CDC)',
    ],
  },
];

export function getThesesCatalog(area?: LegalArea): LegalThesisTemplate[] {
  if (!area || area === LegalArea.OUTRO) {
    return LEGAL_THESES_CATALOG;
  }
  return LEGAL_THESES_CATALOG.filter((t) => t.area === area);
}

export function resolveSelectedTheses(keys: string[]): LegalThesisTemplate[] {
  const unique = new Set(keys.map((k) => k.trim()).filter(Boolean));
  return LEGAL_THESES_CATALOG.filter((t) => unique.has(t.key));
}
