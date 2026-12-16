import type { FileProcessingResult } from '../jobs/job.types';
import type { FileProcessor } from './file-processor';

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
