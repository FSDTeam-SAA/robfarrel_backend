import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import {
  PropertyAnalysisController,
  SharedReportController,
} from './property-analysis.controller';
import { PropertyAnalysisService } from './property-analysis.service';
import { PropertyAccessGuard } from './property-access.guard';
import {
  PropertyAnalysis,
  PropertyAnalysisSchema,
} from './schemas/property-analysis.schema';
import { AiRun, AiRunSchema } from '../ai/schemas/ai-run.schema';
import { AdminDashboardModule } from '../admin-dashboard/admin-dashboard.module';
import { AuthModule } from '../auth/auth.module';
import { CloudinaryModule } from '../../infrastructure/cloudinary/cloudinary.module';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: PropertyAnalysis.name, schema: PropertyAnalysisSchema },
      { name: AiRun.name, schema: AiRunSchema },
    ]),
    AuthModule,
    AdminDashboardModule,
    CloudinaryModule,
  ],
  controllers: [PropertyAnalysisController, SharedReportController],
  providers: [PropertyAnalysisService, PropertyAccessGuard],
  exports: [PropertyAnalysisService],
})
export class PropertyAnalysisModule {}
