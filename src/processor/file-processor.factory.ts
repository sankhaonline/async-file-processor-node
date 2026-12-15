import { CsvProcessor } from './csv.processor';
import { JsonLinesProcessor } from './json-lines.processor';
import { JsonProcessor } from './json.processor';
import type { FileProcessor } from './file-processor';
import { TextProcessor } from './text.processor';

export class FileProcessorFactory {
  private readonly processors: Record<string, FileProcessor> = {
    '.csv': new CsvProcessor(),
    '.json': new JsonProcessor(),
    '.jsonl': new JsonLinesProcessor(),
    '.txt': new TextProcessor(),
  };

  getProcessor(fileName: string): FileProcessor {
    const extension = fileName.slice(fileName.lastIndexOf('.')).toLowerCase();
    const processor = this.processors[extension];
    if (!processor) {
      throw new Error(`Unsupported file type: ${fileName}`);
    }
    return processor;
  }
}
