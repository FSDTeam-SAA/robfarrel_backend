import { IsIn } from 'class-validator';
import { ASSET_KINDS } from '../schemas/property-asset.schema';
import type { AssetKind } from '../schemas/property-asset.schema';

export class UploadAssetsDto {
  @IsIn(ASSET_KINDS) kind: AssetKind;
}
