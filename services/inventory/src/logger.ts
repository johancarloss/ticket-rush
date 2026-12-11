export type LogFields = Record<string, unknown>;

export interface Logger {
  info(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
}

export function createLogger(write: (line: string) => void = (line) => console.log(line)): Logger {
  function log(level: "INFO" | "ERROR", msg: string, fields: LogFields = {}): void {
    write(JSON.stringify({
      ...fields,
      timestamp: new Date().toISOString(),
      level,
      msg,
    }));
  }

  return {
    info: (msg, fields) => log("INFO", msg, fields),
    error: (msg, fields) => log("ERROR", msg, fields),
  };
}
