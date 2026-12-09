export class AppError extends Error {
  constructor(status, code, message, { uncertain = false } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.uncertain = uncertain;
  }
}

export function publicError(error) {
  if (error instanceof AppError) {
    return { code: error.code, message: error.message };
  }
  return { code: 'internal_error', message: 'The service could not complete this request. Contact the operator.' };
}

export function logError(event, error) {
  // Never log upstream errors, documents, filenames, URLs, job capabilities, or credentials.
  console.error(JSON.stringify({ event, code: error instanceof AppError ? error.code : 'internal_error' }));
}
