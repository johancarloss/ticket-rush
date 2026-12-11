export type LogFields = Record<string, unknown>;

export interface Logger {
  info(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
}

function sanitizeValue(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(/[\r\n\u0000-\u001f\u007f]/g, " ");
  }
  return value;
}

function sanitizeFields(fields: LogFields): LogFields {
  const clean: LogFields = {};
  for (const [key, value] of Object.entries(fields)) {
    clean[key] = sanitizeValue(value);
  }
  return clean;
}

export function createLogger(write: (line: string) => void = (line) => console.log(line)): Logger {
  function log(level: "INFO" | "ERROR", msg: string, fields: LogFields = {}): void {
    write(JSON.stringify({
      ...sanitizeFields(fields),
      timestamp: new Date().toISOString(),
      level,
      msg: sanitizeValue(msg),
    }));
  }

  return {
    info: (msg, fields) => log("INFO", msg, fields),
    error: (msg, fields) => log("ERROR", msg, fields),
  };
}
