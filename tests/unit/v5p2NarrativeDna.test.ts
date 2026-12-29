import { describe, expect, it } from 'vitest';
import {
  chunkSourceForDeconstruction,
  extractNarrativeDnaZeroToken,
  validateNarrativeDnaPackJson
} from '@main/domain/style/narrativeDna';

describe('V5 P2: Narrative DNA chunked deconstruction (>48k chars)', () => {
  it('chunks arbitrarily long multi-chapter text without truncation and extracts valid DNA pack', () => {
    const chTemplate = (n: number) =>
      `第${n}章 暗夜刀锋\n\n` +
      `暴雨砸在青石阶上，陆沉握紧断刀冷笑：“你以为债能躲得掉？”\n\n` +
      `黑影骤然贴墙掠过，铜秤在他指尖轻轻一颤，血腥味顺着长街灌进破庙。他盯着廊下那盏将灭未灭的孤灯，没有再往前迈半步，只是缓缓抬手按住了腰后那卷发黄的账簿。\n\n`.repeat(
        18
      ) +
      `敲门声突然炸响——到底是谁在此时叩门？\n\n`;

    const hugeNovel = Array.from({ length: 36 }, (_, idx) => chTemplate(idx + 1)).join('\n');
    expect(hugeNovel.length).toBeGreaterThan(50_000);

    const chunks = chunkSourceForDeconstruction(hugeNovel);
    expect(chunks.length).toBe(36);
    expect(chunks[0]!.title).toContain('暗夜刀锋');

    const pack = extractNarrativeDnaZeroToken({
      id: 'dna-1',
      name: '冷硬夜雨节奏',
      sourceTitle: '测试长篇',
      genreHint: '玄幻',
      sourceText: hugeNovel,
      nowMs: 12345
    });

    expect(pack.fingerprint.chunkCount).toBe(36);
    expect(pack.fingerprint.totalChars).toBeGreaterThan(48_000);
    expect(pack.fingerprint.openingHookScore).toBe(100);
    expect(pack.fingerprint.chapterEndHookRate).toBe(1);
    expect(pack.samples.length).toBeGreaterThan(0);

    const validated = validateNarrativeDnaPackJson(JSON.stringify(pack));
    expect(validated.id).toBe('dna-1');
    expect(validated.schemaVersion).toBe(1);
  });
});
