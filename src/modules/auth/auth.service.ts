import { Injectable, HttpException, HttpStatus } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { createHash } from 'crypto';
import { Model, Types } from 'mongoose';
import * as jwt from 'jsonwebtoken';
import { ConfigService } from '@nestjs/config';
import { User, UserDocument } from './schemas/user.schema';
import { Session, SessionDocument } from './schemas/session.schema';
import type { ClientInfo } from '../../common/utils/client-info.util';
import {
  RegisterDto,
  LoginDto,
  RefreshTokenDto,
  ForgetPasswordDto,
  VerifyCodeDto,
  ResetPasswordDto,
  ChangePasswordDto,
} from './dto/auth.dto';
import { EmailService } from '../../infrastructure/email/email.service';
import { generateOtp } from '../../common/utils/otp.util';


const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
const NO_CLIENT: ClientInfo = { userAgent: '', ip: '' };

@Injectable()
export class AuthService {
  private readonly accessSecret:    string;
  private readonly accessExpires:   string;
  private readonly refreshSecret:   string;
  private readonly refreshExpires:  string;
  private readonly otpExpires:      number;

  constructor(
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(Session.name) private readonly sessionModel: Model<SessionDocument>,
    private readonly configService: ConfigService,
    private readonly emailService: EmailService,
  ) {
    this.accessSecret   = this.configService.get<string>('auth.accessTokenSecret')!;
    this.accessExpires  = this.configService.get<string>('auth.accessTokenExpires', '7d');
    this.refreshSecret  = this.configService.get<string>('auth.refreshTokenSecret')!;
    this.refreshExpires = this.configService.get<string>('auth.refreshTokenExpires', '10d');
    this.otpExpires     = this.configService.get<number>('auth.otpExpires', 900000);
  }

  private issueAccessToken(payload: object): string {
    return jwt.sign(payload, this.accessSecret, { expiresIn: this.accessExpires as any });
  }

  private issueRefreshToken(payload: object): string {
    return jwt.sign(payload, this.refreshSecret, { expiresIn: this.refreshExpires as any });
  }

  private refreshExpiry(token: string): Date {
    const decoded = jwt.decode(token) as jwt.JwtPayload | null;
    return new Date((decoded?.exp ?? Math.floor(Date.now() / 1000) + 10 * 24 * 60 * 60) * 1000);
  }

  /** Each device gets its own session, so signing in on one no longer signs out another. */
  private async openSession(user: UserDocument, client: ClientInfo) {
    const sid          = new Types.ObjectId();
    const payload      = { _id: user._id.toString(), role: user.role, sid: sid.toString() };
    const refreshToken = this.issueRefreshToken(payload);
    await this.sessionModel.create({
      _id:       sid,
      user:      user._id,
      tokenHash: hashToken(refreshToken),
      userAgent: client.userAgent,
      ip:        client.ip,
      expiresAt: this.refreshExpiry(refreshToken),
    });
    return { accessToken: this.issueAccessToken(payload), refreshToken };
  }

  // ─── Auth ───────────────
  async register(dto: RegisterDto) {
    const existing = await this.userModel.findOne({ email: dto.email });
    if (existing) {
      throw new HttpException('User already registered', HttpStatus.BAD_REQUEST);
    }

    const user = await this.userModel.create(dto);

    return {
      message: 'Registered user successfully!',
      data: {
        _id:          user._id,
        name:         user.name,
        companyName: user.companyName,
        email:        user.email,
        role:         user.role,
        profileImage: user.profileImage,
      },
    };
  }

  async login(dto: LoginDto, client: ClientInfo = NO_CLIENT) {
    const user = await this.userModel.findOne({ email: dto.email }).select('+password');
    if (!user) {
      throw new HttpException('User not found', HttpStatus.NOT_FOUND);
    }

    const isMatch = await user.comparePassword(dto.password);
    if (!isMatch) {
      throw new HttpException('Invalid password', HttpStatus.BAD_REQUEST);
    }

    if (user.isSuspended) throw new HttpException('Your account is suspended', HttpStatus.FORBIDDEN);

    const { accessToken, refreshToken } = await this.openSession(user, client);

    return {
      message: 'Login successful',
      data: {
        user: {
          _id:          user._id,
          name:         user.name,
          email:        user.email,
          role:         user.role,
          profileImage: user.profileImage,
          refreshToken,
        },
        accessToken,
      },
    };
  }

  async refreshAccessToken(dto: RefreshTokenDto, client: ClientInfo = NO_CLIENT) {
    if (!dto.refreshToken) {
      throw new HttpException('No refresh token provided', HttpStatus.BAD_REQUEST);
    }

    const invalid = () => new HttpException('Invalid refresh token', HttpStatus.UNAUTHORIZED);
    try {
      const decoded: any = jwt.verify(dto.refreshToken, this.refreshSecret);
      const user = await this.userModel.findById(decoded._id);
      if (!user) throw invalid();
      if (user.isSuspended) throw new HttpException('Your account is suspended', HttpStatus.FORBIDDEN);

      if (!decoded.sid) {
        // Signed in before sessions existed: move that device over to its own session.
        if (user.refreshToken !== dto.refreshToken) throw invalid();
        const tokens = await this.openSession(user, client);
        await this.userModel.updateOne({ _id: user._id }, { refreshToken: null });
        return { message: 'Token refreshed', data: tokens };
      }

      const payload      = { _id: user._id.toString(), role: user.role, sid: decoded.sid };
      const refreshToken = this.issueRefreshToken(payload);
      const rotated = await this.sessionModel.findOneAndUpdate(
        { _id: decoded.sid, user: user._id, tokenHash: hashToken(dto.refreshToken) },
        {
          tokenHash:  hashToken(refreshToken),
          lastUsedAt: new Date(),
          expiresAt:  this.refreshExpiry(refreshToken),
        },
      );
      if (!rotated) throw invalid();

      return {
        message: 'Token refreshed',
        data: { accessToken: this.issueAccessToken(payload), refreshToken },
      };
    } catch (err) {
      if (err instanceof HttpException) throw err;
      throw new HttpException('Invalid or expired refresh token', HttpStatus.UNAUTHORIZED);
    }
  }

  async forgetPassword(dto: ForgetPasswordDto) {
    const user = await this.userModel.findOne({ email: dto.email });
    if (!user) {
      throw new HttpException('Invalid email', HttpStatus.NOT_FOUND);
    }

    const otp = generateOtp();
    user.otp         = otp;
    user.otpExpires  = new Date(Date.now() + this.otpExpires);
    user.otpVerified = false;
    user.resetExpires = null;
    await user.save({ validateBeforeSave: false });

    await this.emailService.sendOtpEmail(dto.email, otp);

    return { message: 'Verification code sent to your email', data: null };
  }

  async verifyCode(dto: VerifyCodeDto) {
    const user = await this.userModel.findOne({ email: dto.email });

    if (!user || !user.otp || !user.otpExpires) {
      throw new HttpException('OTP not found', HttpStatus.NOT_FOUND);
    }

    if (user.otp !== dto.otp || Date.now() > user.otpExpires.getTime()) {
      throw new HttpException('Invalid or expired OTP', HttpStatus.FORBIDDEN);
    }

    user.otp          = null;
    user.otpExpires   = null;
    user.otpVerified  = true;
    user.resetExpires = new Date(Date.now() + 15 * 60 * 1000);
    await user.save({ validateBeforeSave: false });

    return { message: 'Verification successful', data: null };
  }

  async resetPassword(dto: ResetPasswordDto) {
    const user = await this.userModel.findOne({ email: dto.email });
    if (!user) throw new HttpException('Invalid email', HttpStatus.NOT_FOUND);

    if (!user.otpVerified || !user.resetExpires) {
      throw new HttpException('OTP verification required', HttpStatus.FORBIDDEN);
    }

    if (Date.now() > user.resetExpires.getTime()) {
      throw new HttpException('Reset session expired', HttpStatus.FORBIDDEN);
    }

    user.password     = dto.newPassword;
    user.otpVerified  = false;
    user.resetExpires = null;
    user.refreshToken = null;
    await user.save();
    await this.sessionModel.deleteMany({ user: user._id });

    return { message: 'Password reset successfully', data: null };
  }

  /** Keeps the current device signed in and signs every other one out. */
  async changePassword(userId: string, dto: ChangePasswordDto, sessionId?: string | null) {
    const user = await this.userModel.findById(userId).select('+password');
    if (!user) throw new HttpException('User not found', HttpStatus.NOT_FOUND);

    const isMatch = await user.comparePassword(dto.oldPassword);
    if (!isMatch) {
      throw new HttpException('Invalid old password', HttpStatus.BAD_REQUEST);
    }

    user.password = dto.newPassword;
    if (sessionId) user.refreshToken = null;
    await user.save();
    await this.sessionModel.deleteMany({
      user: user._id,
      ...(sessionId && { _id: { $ne: new Types.ObjectId(sessionId) } }),
    });

    return { message: 'Password changed successfully', data: null };
  }

  async logout(userId: string, sessionId?: string | null) {
    if (sessionId) await this.sessionModel.deleteOne({ _id: sessionId, user: userId });
    else await this.userModel.findByIdAndUpdate(userId, { refreshToken: null });
    return { message: 'Logged out successfully', data: null };
  }

  // ─── Active sessions ────────────
  async listSessions(userId: string, sessionId?: string | null) {
    const sessions = await this.sessionModel
      .find({ user: userId, expiresAt: { $gt: new Date() } })
      .sort({ lastUsedAt: -1 })
      .lean();
    return {
      message: 'Sessions fetched successfully',
      data: sessions.map((s) => ({
        _id:        s._id,
        userAgent:  s.userAgent,
        ip:         s.ip,
        lastUsedAt: s.lastUsedAt,
        createdAt:  (s as { createdAt?: Date }).createdAt,
        isCurrent:  String(s._id) === String(sessionId),
      })),
    };
  }

  async revokeSession(userId: string, id: string) {
    if (!Types.ObjectId.isValid(id)) {
      throw new HttpException('Invalid session id', HttpStatus.BAD_REQUEST);
    }
    const result = await this.sessionModel.deleteOne({ _id: id, user: userId });
    if (!result.deletedCount) throw new HttpException('Session not found', HttpStatus.NOT_FOUND);
    return { message: 'Session signed out', data: null };
  }
}
