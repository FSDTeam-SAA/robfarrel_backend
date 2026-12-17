import {
  IsOptional,
  IsString,
  IsDateString,
  IsEnum,
  IsBoolean,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';

export class NotificationPreferencesDto {
  @IsBoolean() analysisCompleted: boolean;
  @IsBoolean() lowCredit: boolean;
  @IsBoolean() billing: boolean;
}

export class UpdateUserDto {
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsString() username?: string;
  @IsOptional() @IsString() companyName?: string;
  @IsOptional() @IsDateString() dob?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsEnum(['male', 'female', 'other']) gender?: string;
  @IsOptional() @IsString() bio?: string;
  @IsOptional() @IsString() language?: string;
  @IsOptional() @IsString() country?: string;
  @IsOptional() @IsString() cityState?: string;
  @IsOptional() @IsString() roadArea?: string;
  @IsOptional() @IsString() postalCode?: string;
  @IsOptional() @IsString() taxId?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => NotificationPreferencesDto)
  notificationPreferences?: NotificationPreferencesDto;
}

export class GetUsersQueryDto {
  @IsOptional() @IsString() page?: string;
  @IsOptional() @IsString() limit?: string;
  @IsOptional() @IsString() search?: string;
  @IsOptional() @IsString() date?: string;
  @IsOptional() @IsString() role?: string;
}

export class SuspendUserDto {
  @IsBoolean() isSuspended: boolean;
}

export class AdminUpdateUserDto extends UpdateUserDto {
  @IsOptional() @IsEnum(['LANDLORD', 'TENANT', 'ADMIN']) role?: string;

  @IsOptional()
  @Transform(({ value }) => value === 'true' || value === true)
  @IsBoolean()
  isVerified?: boolean;

  @IsOptional()
  @Transform(({ value }) => value === 'true' || value === true)
  @IsBoolean()
  hasActiveSubscription?: boolean;
}
