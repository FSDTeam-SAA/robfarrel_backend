import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import * as bcrypt from 'bcryptjs';
import * as jwt from 'jsonwebtoken';
import { RoleType } from '../../../common/enums/role.enum';
import { BCRYPT_ROUNDS } from '../../../core/constants';


@Schema({ _id: false })
export class Address {
  @Prop({ default: '' }) country:    string;
  @Prop({ default: '' }) cityState:  string;
  @Prop({ default: '' }) roadArea:   string;
  @Prop({ default: '' }) postalCode: string;
  @Prop({ default: '' }) taxId:      string;
}

export const AddressSchema = SchemaFactory.createForClass(Address);


@Schema({ _id: false })
export class NotificationPreferences {
  @Prop({ default: true }) analysisCompleted: boolean;
  @Prop({ default: true }) lowCredit: boolean;
  @Prop({ default: true }) billing: boolean;
}

export const NotificationPreferencesSchema = SchemaFactory.createForClass(NotificationPreferences);


@Schema({ timestamps: true })
export class User {
  @Prop({ required: true }) name: string;
  @Prop({ trim: true }) companyName?: string;

  @Prop({ required: true, unique: true, lowercase: true, trim: true, index: true })
  email: string;

  @Prop({ required: true, select: false }) password: string;

  @Prop({ trim: true })   username?: string;
  @Prop({ default: null }) dob?: Date;
  @Prop({ default: null }) phone?: string;

  @Prop({ enum: ['male', 'female', 'other'], default: 'male' })
  gender: string;

  @Prop({ type: String, enum: Object.values(RoleType), default: RoleType.TENANT })
  role: RoleType;

  @Prop({ default: null }) stripeAccountId?: string;
  @Prop({ default: '' })   bio?: string;
  @Prop({ type: AddressSchema, default: () => ({}) }) address?: Address;

  @Prop({ default: '' })               profileImage?: string;
  @Prop({ type: [String], default: [] }) multiProfileImage: string[];
  @Prop({ default: '' })               pdfFile?: string;
  @Prop({ default: '' })               companyLogo?: string;

  /** Which emails the user wants; in-app notifications are always created */
  @Prop({ type: NotificationPreferencesSchema, default: () => ({}) })
  notificationPreferences?: NotificationPreferences;

  @Prop({ default: null })  otp?: string;
  @Prop({ default: null })  otpExpires?: Date;
  @Prop({ default: false }) otpVerified: boolean;
  @Prop({ default: null })  resetExpires?: Date;
  @Prop({ default: false }) isVerified: boolean;
  @Prop({ default: false }) isSuspended: boolean;

  /** Legacy single refresh token; sign-ins now live in the Session collection */
  @Prop({ default: null }) refreshToken?: string;
  @Prop({ type: Date, default: null }) passwordChangedAt?: Date | null;
  @Prop({ default: 0 }) creditBalance: number;

  @Prop({ default: false }) hasActiveSubscription: boolean;
  @Prop({ default: null })  subscriptionExpireDate?: Date;

  @Prop({ type: [{ type: Types.ObjectId, ref: 'User' }], default: [] })
  blockedUsers: Types.ObjectId[];

  @Prop({ default: 'en' }) language: string;

  comparePassword:    (plain: string) => Promise<boolean>;
  generateAccessToken:  (payload: object, secret: string, expiresIn: string) => string;
  generateRefreshToken: (payload: object, secret: string, expiresIn: string) => string;
}

export const UserSchema  = SchemaFactory.createForClass(User);
export type UserDocument = HydratedDocument<User>;   // This is similer to IUser interface but with added methods and properties from Mongoose like _id, save(), etc.


UserSchema.pre('save', async function (next) {
  if (!this.isModified('password')) return next();
  if (!this.isNew) this.passwordChangedAt = new Date();
  this.password = await bcrypt.hash(this.password, BCRYPT_ROUNDS);
  next();
});


UserSchema.methods.comparePassword = function (plain: string): Promise<boolean> {
  return bcrypt.compare(plain, this.password);
};


UserSchema.methods.generateAccessToken = function (
  payload:   object,
  secret:    string,
  expiresIn: string,
): string {
  return jwt.sign(payload, secret, { expiresIn: expiresIn as any });
};


UserSchema.methods.generateRefreshToken = function (
  payload:   object,
  secret:    string,
  expiresIn: string,
): string {
  return jwt.sign(payload, secret, { expiresIn: expiresIn as any });
};
