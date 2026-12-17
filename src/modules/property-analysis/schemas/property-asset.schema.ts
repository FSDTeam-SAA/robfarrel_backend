import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';

export const ASSET_KINDS = ['main_photo', 'additional_photo', 'floor_plan'] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];

/** A property photo or floor plan stored on Cloudinary. */
@Schema({ _id: true })
export class PropertyAsset {
  _id?: Types.ObjectId;
  @Prop({ type: String, enum: ASSET_KINDS, required: true }) kind: AssetKind;
  @Prop({ required: true }) url: string;
  @Prop({ required: true }) publicId: string;
  @Prop({ required: true }) name: string;
  @Prop({ default: 0 }) size: number;
  @Prop({ default: '' }) format: string;
}

export const PropertyAssetSchema = SchemaFactory.createForClass(PropertyAsset);
