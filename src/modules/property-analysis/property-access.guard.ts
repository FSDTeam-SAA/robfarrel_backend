import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, timingSafeEqual } from 'crypto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * Signed-in users, plus the AI service for reads: its property match lists landlord properties
 * with a shared bearer token (AI_BACKEND_READ_TOKEN here, BACKEND_API_TOKEN there).
 */
@Injectable()
export class PropertyAccessGuard implements CanActivate {
  constructor(
    private readonly jwtGuard: JwtAuthGuard,
    private readonly config: ConfigService,
  ) {}

  canActivate(context: ExecutionContext): Promise<boolean> | boolean {
    const request = context.switchToHttp().getRequest();
    const expected = this.config.get<string>('ai.backendReadToken');
    const [type, token] = String(request.headers?.authorization ?? '').split(' ');
    if (
      expected &&
      token &&
      type === 'Bearer' &&
      request.method === 'GET' &&
      timingSafeEqual(digest(token), digest(expected))
    ) {
      request.isServiceReader = true;
      return true;
    }
    return this.jwtGuard.canActivate(context);
  }
}
