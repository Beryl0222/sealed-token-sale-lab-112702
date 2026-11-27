export class SaleError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SaleError';
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return {
      ok: false,
      code: this.code,
      error: this.message,
      details: JSON.parse(JSON.stringify(this.details, bigintReplacer)),
    };
  }
}

export function bigintReplacer(_key, value) {
  return typeof value === 'bigint' ? value.toString() : value;
}

export function json(value) {
  return JSON.parse(JSON.stringify(value, bigintReplacer));
}
