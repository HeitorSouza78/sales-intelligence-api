import { BadRequestException } from '@nestjs/common';

const DISPOSABLE_EMAIL_DOMAINS = new Set<string>([
  '10minutemail.com',
  '10minutemail.net',
  'mailinator.com',
  'guerrillamail.com',
  'guerrillamail.info',
  'guerrillamail.net',
  'guerrillamail.org',
  'guerrillamailblock.com',
  'tempmail.com',
  'temp-mail.org',
  'temp-mail.io',
  'yopmail.com',
  'yopmail.fr',
  'yopmail.net',
  'trashmail.com',
  'trashmail.me',
  'sharklasers.com',
  'getnada.com',
  'nada.email',
  'dispostable.com',
  'maildrop.cc',
  'fakeinbox.com',
  'mohmal.com',
  'mintemail.com',
  'throwawaymail.com',
  'getairmail.com',
  'mailnesia.com',
  'mytemp.email',
  'emailondeck.com',
  'burnermail.io',
]);

/**
 * Rejeita e-mails temporários/descartáveis conhecidos no cadastro (proteção anti-abuso do Trial).
 */
export function assertPermanentEmailDomain(rawEmail: string): void {
  const email = rawEmail.trim().toLowerCase();
  const atIndex = email.lastIndexOf('@');
  if (atIndex <= 0 || atIndex === email.length - 1) {
    return;
  }
  const domain = email.slice(atIndex + 1);
  if (DISPOSABLE_EMAIL_DOMAINS.has(domain)) {
    throw new BadRequestException(
      'E-mails temporários ou descartáveis não são permitidos. Utilize um e-mail corporativo ou pessoal permanente.',
    );
  }
}

/**
 * Normaliza o e-mail para detecção de aliases em múltiplos Trials:
 * - lowercase + trim
 * - remove sufixo +tag da parte local (ex.: joao+1@empresa.com -> joao@empresa.com)
 * - para gmail.com / googlemail.com, remove pontos (.) da parte local e unifica para gmail.com
 */
export function normalizeCanonicalEmail(rawEmail: string): string {
  const cleaned = rawEmail.trim().toLowerCase();
  const atIndex = cleaned.lastIndexOf('@');
  if (atIndex <= 0 || atIndex === cleaned.length - 1) {
    return cleaned;
  }

  let local = cleaned.slice(0, atIndex);
  let domain = cleaned.slice(atIndex + 1);

  if (domain === 'googlemail.com') {
    domain = 'gmail.com';
  }

  const plusIndex = local.indexOf('+');
  if (plusIndex >= 0) {
    local = local.slice(0, plusIndex);
  }

  if (domain === 'gmail.com') {
    local = local.replace(/\./g, '');
  }

  return `${local}@${domain}`;
}
