import {
  Injectable, CanActivate, ExecutionContext, UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { ForbiddenException } from '@nestjs/common';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { USER_SELECT_FIELDS } from '../../core/constants';
import { User, UserDocument } from '../../modules/auth/schemas/user.schema';
import { Session, SessionDocument } from '../../modules/auth/schemas/session.schema';

// if route is public -> Extract & Verify JWT token -> find user -> attach user to request -> return true/false

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly reflector: Reflector,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(Session.name) private readonly sessionModel: Model<SessionDocument>,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest();
    const token = this.extractToken(request);
    if (!token) throw new UnauthorizedException('No token provided');

    try {
      const decoded = this.jwtService.verify(token, {
        secret: this.configService.get<string>('auth.accessTokenSecret'),
      });

      // Tokens issued before sessions existed carry no `sid` and stay valid until they expire.
      // The id is cast here because `user` is not cast by the schema.
      if (
        decoded.sid &&
        !(await this.sessionModel.exists({
          _id: decoded.sid,
          user: new Types.ObjectId(String(decoded._id)),
        }))
      ) {
        throw new UnauthorizedException('This session has been signed out');
      }

      const user = await this.userModel.findById(decoded._id).select(USER_SELECT_FIELDS);
      if (!user) throw new UnauthorizedException('User not found');
      if (user.isSuspended) throw new ForbiddenException('Your account is suspended');

      request.user = user;
      request.sessionId = decoded.sid ?? null;
      return true;
    } catch (err) {
      if (err instanceof UnauthorizedException || err instanceof ForbiddenException) throw err;
      throw new UnauthorizedException('Invalid or expired token');
    }
  }

  private extractToken(request: any): string | null {
    const auth = request.headers?.authorization;
    if (!auth) return null;
    const [type, token] = auth.split(' ');
    return type === 'Bearer' ? (token ?? null) : null;
  }
}
