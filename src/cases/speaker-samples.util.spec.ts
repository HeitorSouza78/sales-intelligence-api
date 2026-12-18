import { describe, expect, it } from 'vitest';
import {
  computeSpeakerProgress,
  extractSpeakerSamples,
  normalizeTranscriptSegments,
} from './speaker-samples.util';

describe('speaker-samples.util', () => {
  it('normaliza IDs S001, S002 quando ausentes em segmentos legados', () => {
    const normalized = normalizeTranscriptSegments([
      { startSeconds: 0, endSeconds: 2, speaker: 'Speaker 0', text: 'Sim.' },
      {
        startSeconds: 3,
        endSeconds: 10,
        speaker: 'Speaker 0',
        text: 'A audiência está aberta para instrução processual.',
      },
    ]);

    expect(normalized).toHaveLength(2);
    expect(normalized?.[0].id).toBe('S001');
    expect(normalized?.[1].id).toBe('S002');
  });

  it('ignora falas curtas de ruído ("Sim", "Alô", "Ok"), escolhe trecho limpo de 3-12s, limita janela a 6s e gera fallbackSample', () => {
    const samples = extractSpeakerSamples([
      {
        startSeconds: 0,
        endSeconds: 1,
        speaker: 'Speaker 0',
        text: 'Alô?',
      },
      {
        startSeconds: 1.5,
        endSeconds: 2.2,
        speaker: 'Speaker 0',
        text: 'Sim.',
      },
      {
        startSeconds: 5,
        endSeconds: 15, // 10s -> janela deve ser limitada a 5..11 (6s)
        speaker: 'Speaker 0',
        text: 'Bom dia a todos, vamos iniciar a oitiva do preposto da reclamada nesta audiência una.',
      },
      {
        startSeconds: 20,
        endSeconds: 26,
        speaker: 'Speaker 0',
        text: 'Por favor, confirme seu nome completo e o cargo que ocupa na empresa atualmente.',
      },
      {
        startSeconds: 30,
        endSeconds: 31,
        speaker: 'Speaker 1',
        text: 'Ok.',
      },
      {
        startSeconds: 32,
        endSeconds: 37,
        speaker: 'Speaker 1',
        text: 'Meu nome é João Silva, sou gerente de operações da reclamada desde 2021.',
      },
    ]);

    expect(samples).toHaveLength(2);

    const spk0 = samples.find((s) => s.speakerKey === 'Speaker 0')!;
    expect(spk0.sampleSegmentId).toBe('S003');
    expect(spk0.sampleStartSeconds).toBe(5);
    expect(spk0.sampleEndSeconds).toBe(11); // 5 + 6s max
    expect(spk0.sampleText).toContain('oitiva do preposto');
    expect(spk0.fallbackSample?.segmentId).toBe('S004');
    expect(spk0.segmentCount).toBe(4);

    const spk1 = samples.find((s) => s.speakerKey === 'Speaker 1')!;
    expect(spk1.sampleSegmentId).toBe('S006');
    expect(spk1.sampleStartSeconds).toBe(32);
    expect(spk1.sampleEndSeconds).toBe(37);
    expect(spk1.fallbackSample?.segmentId).toBe('S005');
  });

  it('calcula speakerProgress corretamente com speakerLabels aplicados', () => {
    const segments = [
      {
        id: 'S001',
        startSeconds: 0,
        endSeconds: 5,
        speaker: 'Speaker 0',
        text: 'Declaro aberta a audiência trabalhista.',
      },
      {
        id: 'S002',
        startSeconds: 6,
        endSeconds: 11,
        speaker: 'Speaker 1',
        text: 'Confirmo que o reclamante trabalhava até as 20 horas.',
      },
    ];

    const progress = computeSpeakerProgress(segments, {
      'Speaker 0': {
        name: 'Dra. Helena',
        role: 'JUIZ',
        evidentiaryWeight: 'NEUTRAL',
      },
    });

    expect(progress).toEqual({ totalSpeakers: 2, labeledSpeakers: 1 });
  });
});
