/** The levels the server logs at; the level prefixes each stderr line. */
export type LogLevel = 'INFO' | 'WARNING' | 'ERROR';

/** Writes one line to stderr as is, for the CLI usage error; everything else goes through `log`. */
export function logLine(message: string): void {
  process.stderr.write(`${message}\n`);
}

export function log(level: LogLevel, message: string): void {
  logLine(`${level}: ${message}`);
}
