type LogLevel = 'INFO' | 'WARN' | 'ERROR';

function writeLog(level: LogLevel, message: string, details?: string): void {
  const entry = {
    level,
    message,
    ...(details ? { details } : {}),
  };
  const output = JSON.stringify(entry);
  if (level === 'ERROR') {
    console.error(output);
  } else if (level === 'WARN') {
    console.warn(output);
  } else {
    console.log(output);
  }
}

export const structuredLogger = {
  log(message: string): void {
    writeLog('INFO', message);
  },
  warn(message: string): void {
    writeLog('WARN', message);
  },
  error(message: string, details?: string): void {
    writeLog('ERROR', message, details);
  },
};
