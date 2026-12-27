export class GobError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'GobError';
  }
}

export class GobDecodeError extends GobError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'GobDecodeError';
  }
}

export class GobEncodeError extends GobError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'GobEncodeError';
  }
}

export class EndOfStreamError extends GobError {
  constructor(message = 'end of gob stream') {
    super(message);
    this.name = 'EndOfStreamError';
  }
}

/**
 * The buffer ends partway through a value: inside a message, or between the
 * messages of a value that spans several (an interface value whose concrete
 * type is new to the stream continues in a later message). A clean end of
 * stream, exactly between two values, is `EndOfStreamError` instead.
 *
 * For a complete stream this means it was truncated. When the decoder is fed
 * incrementally it can also mean the rest has not arrived yet: the decoder
 * rolls back to the start of the value, so the same call succeeds once
 * `feed()` has supplied the missing bytes.
 */
export class UnexpectedEndOfStreamError extends GobDecodeError {
  constructor(message = 'unexpected end of gob stream') {
    super(message);
    this.name = 'UnexpectedEndOfStreamError';
  }
}

/**
 * True for the error a JavaScript engine throws when the call stack
 * overflows. Internal: not exported from the package.
 */
export function isStackOverflow(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  // No regular expression here: V8 compiles one lazily, and compiling it
  // with the stack nearly exhausted throws a SyntaxError of its own.
  const m = e.message;
  switch (e.name) {
    // V8 and JavaScriptCore: "Maximum call stack size exceeded".
    case 'RangeError': return m.includes('call stack');
    // SpiderMonkey: "too much recursion".
    case 'InternalError': return m.includes('too much recursion');
    // V8, for a regular expression first compiled near the stack's end.
    case 'SyntaxError': return m.includes('Stack overflow');
  }
  return false;
}
