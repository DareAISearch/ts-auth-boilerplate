export class HttpError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, message: string, code: string) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export class UnauthorizedError extends HttpError {
  constructor(message = 'Missing or invalid bearer token') {
    super(401, message, 'unauthorized');
  }
}

export class ForbiddenError extends HttpError {
  constructor(message: string) {
    super(403, message, 'forbidden');
  }
}

export class AuthError extends Error {}

// Deliberately not an AuthError subclass: it's an upstream/infra failure, not a verdict about the
// token being verified, so requireAuth must not translate it into a 401.
export class JwksUnavailableError extends Error {}

export class UpstreamError extends Error {}

export class AuthConfigError extends Error {}
