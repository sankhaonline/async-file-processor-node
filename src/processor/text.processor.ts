import type { FileProcessingResult } from '../jobs/job.types';
import type { FileProcessor } from './file-processor';
import { Readable } from 'node:stream';
import { decodeUtf8 } from './utf8-stream';

export class TextProcessor implements FileProcessor {
  process(content: string): FileProcessingResult {
    const frequency = new Map<string, number>();
    let wordCount = 0;
    for (const match of content
      .toLocaleLowerCase('und')
      .matchAll(/[\p{L}\p{N}]+/gu)) {
      const word = match[0];
      frequency.set(word, (frequency.get(word) ?? 0) + 1);
      wordCount++;
    }
    return this.result(wordCount, frequency);
  }

  async processStream(input: Readable): Promise<FileProcessingResult> {
    const frequency = new Map<string, number>();
    let wordCount = 0;
    let remaining = '';
    for await (const chunk of decodeUtf8(input)) {
      const content = remaining + chunk;
      let token = '';
      let consumedThrough = content.length;
      for (let index = 0; index < content.length; index++) {
        const character = String.fromCodePoint(content.codePointAt(index)!);
        if (character.length === 2) index++;
        if (/[\p{L}\p{N}]/u.test(character)) {
          token += character;
          continue;
        }
        if (token) {
          const word = token.toLocaleLowerCase('und');
          frequency.set(word, (frequency.get(word) ?? 0) + 1);
          wordCount++;
          token = '';
        }
        consumedThrough = index + 1;
      }
      remaining = token || content.slice(consumedThrough);
    }
    if (remaining) {
      const word = remaining.toLocaleLowerCase('und');
      frequency.set(word, (frequency.get(word) ?? 0) + 1);
      wordCount++;
    }
    return this.result(wordCount, frequency);
  }

  private result(
    wordCount: number,
    frequency: Map<string, number>,
  ): FileProcessingResult {
    const topTokens = Object.fromEntries(
      [...frequency.entries()]
        .sort(([leftWord, leftCount], [rightWord, rightCount]) => {
          if (leftCount !== rightCount) {
            return rightCount - leftCount;
          }
          return leftWord < rightWord ? -1 : leftWord > rightWord ? 1 : 0;
        })
        .slice(0, 5),
    );
    return {
      fileType: 'TEXT',
      metrics: { wordCount, topTokens },
    };
  }
}
