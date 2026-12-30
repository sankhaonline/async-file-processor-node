import { describe, expect, it } from 'vitest';
import { TextProcessor } from './text.processor';
import { Readable } from 'node:stream';

describe('TextProcessor', () => {
  it('counts unicode words case-insensitively and returns the most frequent tokens', () => {
    expect(new TextProcessor().process('Été été DOG dog dog')).toEqual({
      fileType: 'TEXT',
      metrics: {
        wordCount: 5,
        topTokens: { dog: 3, été: 2 },
      },
    });
  });

  it('preserves tokens that cross stream chunk boundaries', async () => {
    const result = await new TextProcessor().processStream(
      Readable.from([Buffer.from('Hello wo'), Buffer.from('rld hello')]),
    );
    expect(result.metrics).toEqual({
      wordCount: 3,
      topTokens: { hello: 2, world: 1 },
    });
  });

  it('selects tied top tokens using the same lexical order across runtimes', () => {
    expect(
      new TextProcessor().process('foxtrot echo delta charlie bravo alpha')
        .metrics.topTokens,
    ).toEqual({
      alpha: 1,
      bravo: 1,
      charlie: 1,
      delta: 1,
      echo: 1,
    });
  });
});
