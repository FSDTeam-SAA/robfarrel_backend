import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';

export class DashboardChartQueryDto {
  @IsOptional()
  @IsIn(['7d', '30d', '12m'])
  range?: '7d' | '30d' | '12m';
}

export class RecentAnalysesQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20)
  limit?: number;
}
