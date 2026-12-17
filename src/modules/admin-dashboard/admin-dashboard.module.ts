import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AdminDashboardController } from './admin-dashboard.controller';
import { AdminDashboardService } from './admin-dashboard.service';
import { User, UserSchema } from '../auth/schemas/user.schema';
import { CreditTransaction, CreditTransactionSchema } from '../credit-purchase/schemas/credit-transaction.schema';
import {
  PropertyAnalysis,
  PropertyAnalysisSchema,
} from '../property-analysis/schemas/property-analysis.schema';
import { AiRun, AiRunSchema } from '../ai/schemas/ai-run.schema';
import { AuthModule } from '../auth/auth.module';
import { AiModule } from '../ai/ai.module';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: User.name, schema: UserSchema },
      { name: CreditTransaction.name, schema: CreditTransactionSchema },
      { name: PropertyAnalysis.name, schema: PropertyAnalysisSchema },
      { name: AiRun.name, schema: AiRunSchema },
    ]),
    AuthModule,
    AiModule,
  ],
  controllers: [AdminDashboardController],
  providers: [AdminDashboardService],
  exports: [AdminDashboardService],
})
export class AdminDashboardModule {}