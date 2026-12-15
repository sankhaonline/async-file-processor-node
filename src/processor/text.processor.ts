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
          return rightCount - leftCount || leftWord.localeCompare(rightWord);
        })
        .slice(0, 5),
    );
    return {
      fileType: 'TEXT',
      metrics: { wordCount, topTokens },
    };
  }
}
