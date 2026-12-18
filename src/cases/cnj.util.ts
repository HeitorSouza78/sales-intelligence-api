import { BadRequestException } from '@nestjs/common';

const CNJ_FORMATTED_REGEX = /^\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}$/;

/**
 * Normaliza e valida um número CNJ no padrão NNNNNNN-DD.AAAA.J.TR.OOOO.
 * Aceita entrada com ou sem máscara (20 dígitos). Retorna null se vazio/omitido.
 * Rejeita formatos inválidos com 400 Bad Request.
 */
export function normalizeCnjNumber(
  raw: string | null | undefined,
): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const digits = trimmed.replace(/\D/g, '');
  if (digits.length !== 20) {
    throw new BadRequestException(
      'Número CNJ inválido. Informe 20 dígitos no padrão NNNNNNN-DD.AAAA.J.TR.OOOO.',
    );
  }

  const formatted = `${digits.slice(0, 7)}-${digits.slice(7, 9)}.${digits.slice(9, 13)}.${digits.slice(13, 14)}.${digits.slice(14, 16)}.${digits.slice(16, 20)}`;
  if (!CNJ_FORMATTED_REGEX.test(formatted)) {
    throw new BadRequestException(
      'Número CNJ inválido. Informe no padrão NNNNNNN-DD.AAAA.J.TR.OOOO.',
    );
  }
  return formatted;
}
