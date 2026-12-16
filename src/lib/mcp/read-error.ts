/** A read refused with an HTTP-like status (400 bad input, 403 not allowed, 404 not visible). */
export class ReadError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
