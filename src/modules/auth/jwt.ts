import jwt, { type SignOptions } from 'jsonwebtoken';
import type { Env } from '../../config/env.js';
import { AppError } from '../../shared/errors.js';

export type ActorRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export interface AuthTokenPayload {
  sub: string;
  role: ActorRole;
}

export function signAuthToken(payload: AuthTokenPayload, env: Env): string {
  const options: SignOptions = {
    expiresIn: env.JWT_EXPIRES_IN as SignOptions['expiresIn'],
  };
  return jwt.sign({ role: payload.role }, env.JWT_SECRET, {
    ...options,
    subject: payload.sub,
  });
}

export function verifyAuthToken(token: string, env: Env): AuthTokenPayload {
  try {
    const decoded = jwt.verify(token, env.JWT_SECRET) as jwt.JwtPayload;
    const sub = decoded.sub;
    const role = decoded.role;

    if (
      typeof sub !== 'string' ||
      !sub ||
      (role !== 'customer' && role !== 'restaurant' && role !== 'rider' && role !== 'admin')
    ) {
      throw new AppError(401, 'INVALID_TOKEN', 'Invalid authentication token claims');
    }

    return { sub, role };
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    throw new AppError(401, 'INVALID_TOKEN', 'Invalid or expired authentication token');
  }
}
