import { BadRequestException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { assertSafeWebhookUrl, isPrivateOrReservedIp } from './ssrf-guard.js';

describe('Anti-SSRF Guard (assertSafeWebhookUrl)', () => {
  it('rejeita protocolos que não sejam HTTPS (http, file, ftp)', async () => {
    const publicLookup = vi.fn().mockResolvedValue([
      { address: '54.230.10.20', family: 4 },
    ]);

    await expect(
      assertSafeWebhookUrl('http://hooks.zapier.com/hooks/catch/123', publicLookup),
    ).rejects.toThrow(BadRequestException);

    await expect(
      assertSafeWebhookUrl('file:///etc/passwd', publicLookup),
    ).rejects.toThrow(BadRequestException);

    await expect(
      assertSafeWebhookUrl('ftp://example.com/file', publicLookup),
    ).rejects.toThrow(BadRequestException);

    expect(publicLookup).not.toHaveBeenCalled();
  });

  it('rejeita credenciais embutidas na URL', async () => {
    const publicLookup = vi.fn().mockResolvedValue([
      { address: '54.230.10.20', family: 4 },
    ]);

    await expect(
      assertSafeWebhookUrl('https://user:pass@hooks.zapier.com/catch', publicLookup),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejeita localhost e subdomínios internos', async () => {
    const publicLookup = vi.fn();

    for (const url of [
      'https://localhost/webhook',
      'https://api.localhost/webhook',
      'https://service.internal/webhook',
      'https://printer.local/webhook',
    ]) {
      await expect(assertSafeWebhookUrl(url, publicLookup)).rejects.toThrow(
        BadRequestException,
      );
    }

    expect(publicLookup).not.toHaveBeenCalled();
  });

  it('rejeita IPs literais privados, loopback, link-local e metadado AWS (169.254.169.254)', async () => {
    const blockedUrls = [
      'https://127.0.0.1/hook',
      'https://10.0.0.5/hook',
      'https://172.16.0.1/hook',
      'https://192.168.1.10/hook',
      'https://169.254.169.254/latest/meta-data/',
      'https://0.0.0.0/hook',
      'https://[::1]/hook',
      'https://[fc00::1]/hook',
      'https://[fe80::1]/hook',
      'https://[::ffff:127.0.0.1]/hook',
      'https://[::ffff:169.254.169.254]/hook',
    ];

    for (const url of blockedUrls) {
      await expect(assertSafeWebhookUrl(url)).rejects.toThrow(
        BadRequestException,
      );
    }
  });

  it('rejeita hostname público cujo DNS resolve para IP privado ou metadado de nuvem', async () => {
    const dnsRebindToMetadata = vi.fn().mockResolvedValue([
      { address: '54.230.10.20', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ]);

    await expect(
      assertSafeWebhookUrl('https://evil.example.com/webhook', dnsRebindToMetadata),
    ).rejects.toThrow(BadRequestException);

    const dnsRebindToLoopbackV6 = vi.fn().mockResolvedValue([
      { address: '::1', family: 6 },
    ]);

    await expect(
      assertSafeWebhookUrl('https://evil6.example.com/webhook', dnsRebindToLoopbackV6),
    ).rejects.toThrow(BadRequestException);
  });

  it('aceita URL HTTPS pública com DNS resolvendo apenas para IPs públicos', async () => {
    const publicLookup = vi.fn().mockResolvedValue([
      { address: '54.86.9.50', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ]);

    const result = await assertSafeWebhookUrl(
      'https://hooks.zapier.com/hooks/catch/12345/abcde/',
      publicLookup,
    );

    expect(result.href).toBe('https://hooks.zapier.com/hooks/catch/12345/abcde/');
    expect(publicLookup).toHaveBeenCalledWith('hooks.zapier.com');
  });

  it('identifica corretamente IPs públicos vs privados/reservados', () => {
    expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false);
    expect(isPrivateOrReservedIp('172.15.255.255')).toBe(false);
    expect(isPrivateOrReservedIp('172.32.0.1')).toBe(false);
    expect(isPrivateOrReservedIp('172.20.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:a9fe:a9fe')).toBe(true);
    expect(isPrivateOrReservedIp('2606:4700:4700::1111')).toBe(false);
  });
});
