import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

/** One signed-in device. Its _id is the `sid` claim of that device's tokens. */
@Schema({ timestamps: true })
export class Session {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  user: Types.ObjectId;

  /** SHA-256 of the current refresh token; the token itself is never stored */
  @Prop({ required: true, index: true }) tokenHash: string;

  @Prop({ default: '' }) userAgent: string;
  @Prop({ default: '' }) ip: string;
  @Prop({ type: Date, default: Date.now }) lastUsedAt: Date;
  @Prop({ type: Date, required: true }) expiresAt: Date;
}

export const SessionSchema = SchemaFactory.createForClass(Session);
// MongoDB removes a session once its refresh token can no longer be used.
SessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export type SessionDocument = HydratedDocument<Session>;
