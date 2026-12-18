import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import {
  CasePdfParserService,
  isExcerptAnchoredInPage,
} from './case-pdf-parser.service';
import { normalizeCnjNumber } from './cnj.util';

/**
 * Gera um PDF mínimo válido (PDF 1.4) com texto selecionável por página,
 * permitindo testar o parser `unpdf` sem depender de arquivos externos.
 */
function buildMinimalPdf(pagesText: string[]): Buffer {
  const objects: string[] = [];
  // 1: Catalog, 2: Pages, 3: Font
  const pageObjectIds: number[] = [];
  let nextId = 4;

  const pageBlocks: Array<{ pageId: number; contentId: number; text: string }> =
    [];
  for (const text of pagesText) {
    const pageId = nextId++;
    const contentId = nextId++;
    pageObjectIds.push(pageId);
    pageBlocks.push({ pageId, contentId, text });
  }

  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj');
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjectIds.length} >>\nendobj`,
  );
  objects.push(
    '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj',
  );

  for (const block of pageBlocks) {
    objects.push(
      `${block.pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${block.contentId} 0 R >>\nendobj`,
    );
    const escaped = block.text
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');
    const stream = escaped
      ? `BT /F1 8 Tf 24 720 Td (${escaped}) Tj ET`
      : 'q Q';
    objects.push(
      `${block.contentId} 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream\nendobj`,
    );
  }

  let body = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, 'utf8'));
    body += `${obj}\n`;
  }

  const xrefOffset = Buffer.byteLength(body, 'utf8');
  body += `xref\n0 ${objects.length + 1}\n`;
  body += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i += 1) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return Buffer.from(body, 'utf8');
}

describe('normalizeCnjNumber', () => {
  it('normaliza 20 dígitos crus para o padrão CNJ', () => {
    expect(normalizeCnjNumber('00102345620255150001')).toBe(
      '0010234-56.2025.5.15.0001',
    );
  });

  it('mantém número CNJ já formatado e ignora espaços', () => {
    expect(normalizeCnjNumber('  0010234-56.2025.5.15.0001  ')).toBe(
      '0010234-56.2025.5.15.0001',
    );
  });

  it('retorna null quando vazio ou omitido', () => {
    expect(normalizeCnjNumber('')).toBeNull();
    expect(normalizeCnjNumber('   ')).toBeNull();
    expect(normalizeCnjNumber(null)).toBeNull();
    expect(normalizeCnjNumber(undefined)).toBeNull();
  });

  it('lança BadRequestException quando quantidade de dígitos é diferente de 20', () => {
    expect(() => normalizeCnjNumber('123456')).toThrow(BadRequestException);
  });
});

describe('CasePdfParserService', () => {
  const parser = new CasePdfParserService();

  it('detecta magic bytes %PDF- corretamente', () => {
    expect(parser.hasPdfMagicBytes(Buffer.from('%PDF-1.7\n...'))).toBe(true);
    expect(parser.hasPdfMagicBytes(Buffer.from('NOT_A_PDF_FILE'))).toBe(false);
    expect(parser.hasPdfMagicBytes(Buffer.from('%PD'))).toBe(false);
  });

  it('rejeita arquivo falso sem magic bytes %PDF- com BadRequestException', async () => {
    const fakeBuffer = Buffer.from('<html>not a pdf</html>', 'utf8');
    await expect(parser.parsePdfBuffer(fakeBuffer)).rejects.toThrow(
      BadRequestException,
    );
  });

  it('extrai texto página a página de um PDF válido com texto selecionável', async () => {
    const pdf = buildMinimalPdf([
      'Peticao Inicial Trabalhista: reclamante pleiteia horas extras e adicional de insalubridade no periodo de 2022 a 2024.',
      'Contestacao da reclamada: impugna controle de jornada e alega cargo de confianca nos termos do artigo 62 da CLT.',
    ]);

    const result = await parser.parsePdfBuffer(pdf);

    expect(result.pageCount).toBe(2);
    expect(result.isScanned).toBe(false);
    expect(result.pages).toHaveLength(2);
    expect(result.pages[0].pageNumber).toBe(1);
    expect(result.pages[0].text).toContain('horas extras');
    expect(result.pages[1].pageNumber).toBe(2);
    expect(result.pages[1].text).toContain('artigo 62 da CLT');

    const chunks = parser.chunkPages(result.pages);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0].pageNumber).toBe(1);
    expect(chunks[1].pageNumber).toBe(2);
  });

  it('marca isScanned=true (NEEDS_OCR) quando PDF não possui texto extraível', async () => {
    const scannedPdf = buildMinimalPdf(['', '']);
    const result = await parser.parsePdfBuffer(scannedPdf);

    expect(result.pageCount).toBe(2);
    expect(result.isScanned).toBe(true);
  });

  it('valida ancoragem literal de trecho na página (>= 70% dos tokens)', () => {
    const pageText =
      'O reclamante trabalhava das 08h as 20h sem intervalo intrajornada e sem pagamento de horas extras.';
    expect(
      isExcerptAnchoredInPage(
        'reclamante trabalhava das 08h as 20h sem pagamento de horas extras',
        pageText,
      ),
    ).toBe(true);
    expect(
      isExcerptAnchoredInPage(
        'contrato de locacao comercial com clausula penal de rescisao antecipada',
        pageText,
      ),
    ).toBe(false);
  });
});
