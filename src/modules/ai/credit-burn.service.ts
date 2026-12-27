import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { User, UserDocument } from '../auth/schemas/user.schema';
import { CreditTransaction } from '../credit-purchase/schemas/credit-transaction.schema';
import { PropertyAnalysis } from '../property-analysis/schemas/property-analysis.schema';
import { AiRun, AiRunDocument } from './schemas/ai-run.schema';
import {
  CreditUsage,
  CreditUsageDocument,
} from './schemas/credit-usage.schema';
import { applyBurn, creditsForTokens, isChargeable } from './credit-burn.util';
import {
  addEstimates,
  CreditEstimate,
  DEFAULT_RANGES,
  estimateCredits,
  EstimatedModule,
  SAMPLE_LIMIT,
} from './credit-estimate.util';
import { STALE_RUN_MS } from './render-report.util';
import {
  createFilter,
  createMeta,
  createPaginationInfo,
} from '../../common/utils/pagination.util';
import { CreditUsageQueryDto } from './dto/ai.dto';

/** Converts AI tokens into credits and deducts them exactly once per run. */
@Injectable()
export class CreditBurnService {
  private readonly logger = new Logger(CreditBurnService.name);

  constructor(
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(AiRun.name) private readonly aiRunModel: Model<AiRunDocument>,
    @InjectModel(CreditUsage.name)
    private readonly usageModel: Model<CreditUsageDocument>,
    private readonly configService: ConfigService,
  ) {}

  get tokensPerCredit(): number {
    return this.configService.get<number>('ai.tokensPerCredit');
  }

  /** What an analysis, one automatic rendering and one extra concept usually cost. */
  async getEstimates() {
    const [analysis, rendering, fit, cost] = await Promise.all([
      this.estimate('analysis_run'),
      this.estimate('visualize'),
      this.estimate('fit_score'),
      this.estimate('cost'),
    ]);
    return {
      message: 'Credit estimates fetched successfully',
      data: {
        analysis,
        rendering,
        concept: addEstimates(fit, cost),
        autoRenderings: this.configService.get<number>('ai.autoRenderConcepts') ?? 0,
      },
    };
  }

  /**
   * From the newest completed runs of the module, whoever started them. Runs without tokens
   * (demo data) and partial runs say nothing about what a full run costs.
   */
  private async estimate(module: EstimatedModule): Promise<CreditEstimate> {
    const runs = await this.aiRunModel
      .find({
        module,
        status: 'completed',
        totalTokens: { $gt: 0 },
        // Several photos cost more; the estimate is for the usual one-photo rendering.
        ...(module === 'visualize' && { 'request.images': { $size: 1 } }),
      })
      .sort({ createdAt: -1 })
      .limit(SAMPLE_LIMIT)
      .select('totalTokens')
      .lean();
    return estimateCredits(
      module,
      runs.map((run) => run.totalTokens),
      this.tokensPerCredit,
      this.configService.get<number>('ai.minCreditsToRun'),
    );
  }

  /** Credits that the user's unfinished analyses and renderings are going to burn. */
  private async reservedCredits(userId: string | Types.ObjectId): Promise<number> {
    const active = await this.aiRunModel
      .find({
        user: userId,
        module: { $in: ['analysis_run', 'visualize'] },
        status: { $in: ['pending', 'running'] },
        creditsCharged: null,
        createdAt: { $gte: new Date(Date.now() - STALE_RUN_MS) },
      })
      .select('module')
      .lean();
    let reserved = 0;
    for (const module of ['analysis_run', 'visualize'] as const) {
      const count = active.filter((run) => run.module === module).length;
      if (count) reserved += count * (await this.estimate(module)).required;
    }
    return reserved;
  }

  /**
   * 402 before any AI spend when the balance cannot cover the run: at least AI_MIN_CREDITS_TO_RUN,
   * or what such runs cost at the low end, on top of what running jobs are going to burn.
   */
  async assertCanRun(userId: string | Types.ObjectId, module: string) {
    const user = await this.userModel.findById(userId).select('creditBalance');
    if (!user) throw new HttpException('User not found', HttpStatus.NOT_FOUND);
    const [{ required }, reserved] = await Promise.all([
      module in DEFAULT_RANGES
        ? this.estimate(module as EstimatedModule)
        : { required: this.configService.get<number>('ai.minCreditsToRun') },
      this.reservedCredits(userId),
    ]);
    if ((user.creditBalance || 0) < required + reserved) {
      throw new HttpException(
        `Insufficient credits: this needs at least ${required} credit(s)` +
          (reserved ? `, and ${reserved} more are set aside for runs in progress` : ''),
        HttpStatus.PAYMENT_REQUIRED,
      );
    }
  }

  /**
   * Burn credits for a finished run. Idempotent: the run is claimed atomically, so a retried
   * callback or a duplicate call never charges twice. Failed runs are claimed with 0 credits.
   */
  async chargeRun(run: AiRunDocument): Promise<CreditUsageDocument | null> {
    const claimed = await this.aiRunModel.findOneAndUpdate(
      {
        _id: run._id,
        creditsCharged: null,
        status: { $in: ['completed', 'partial', 'failed'] },
      },
      { $set: { creditsCharged: 0 } },
      { new: true },
    );
    if (!claimed) return null;
    run.creditsCharged = 0;
    if (!isChargeable(claimed.status)) return null;

    const tokensPerCredit = this.tokensPerCredit;
    const creditsBurned = creditsForTokens(
      claimed.totalTokens,
      tokensPerCredit,
    );
    if (creditsBurned === 0) return null;

    // Deduct atomically and never below zero; `before` is the pre-update document.
    const before = await this.userModel.findOneAndUpdate(
      { _id: claimed.user },
      [
        {
          $set: {
            creditBalance: {
              $max: [
                0,
                {
                  $subtract: [
                    { $ifNull: ['$creditBalance', 0] },
                    creditsBurned,
                  ],
                },
              ],
            },
          },
        },
      ],
      { new: false, projection: { creditBalance: 1 } },
    );
    const { creditsDeducted, balanceAfter } = applyBurn(
      before?.creditBalance ?? 0,
      creditsBurned,
    );
    if (creditsDeducted < creditsBurned) {
      this.logger.warn(
        `Run ${claimed._id}: burned ${creditsBurned} credits but only ${creditsDeducted} were available`,
      );
    }

    await this.aiRunModel.updateOne(
      { _id: claimed._id },
      { $set: { creditsCharged: creditsDeducted } },
    );
    run.creditsCharged = creditsDeducted;
    return this.usageModel.create({
      user: claimed.user,
      aiRun: claimed._id,
      module: claimed.module,
      totalTokens: claimed.totalTokens,
      tokensPerCredit,
      creditsBurned,
      creditsDeducted,
      balanceBefore: before?.creditBalance ?? 0,
      balanceAfter,
    });
  }

  // ─── User: own credit burn history ─────────────────────
  async getMyUsage(userId: string, query: CreditUsageQueryDto) {
    const result = await this.list({ ...query, userId });
    const user = await this.userModel.findById(userId).select('creditBalance');
    const [totals] = await this.usageModel.aggregate([
      { $match: { user: new Types.ObjectId(userId) } },
      this.totalsStage(),
    ]);
    return {
      message: 'Credit usage fetched successfully',
      meta: result.meta,
      data: {
        creditBalance: user?.creditBalance ?? 0,
        tokensPerCredit: this.tokensPerCredit,
        totals: this.totalsOf(totals),
        usage: result.usage,
        paginationInfo: result.paginationInfo,
      },
    };
  }

  // ─── User: AI runs and purchases in one list ───────────
  async getMyLedger(userId: string, query: CreditUsageQueryDto) {
    const page = Number(query.page || 1);
    const limit = Number(query.limit || 10);
    const user = new Types.ObjectId(userId);
    const collection = (name: string) =>
      this.usageModel.db.model(name).collection.name;

    const [result] = await this.usageModel.aggregate([
      { $match: { user } },
      {
        $project: {
          type: 'usage',
          module: 1,
          aiRun: 1,
          date: '$createdAt',
          credits: { $multiply: ['$creditsDeducted', -1] },
          balanceAfter: 1,
        },
      },
      {
        $unionWith: {
          coll: collection(CreditTransaction.name),
          pipeline: [
            { $match: { user, status: 'completed' } },
            {
              $project: {
                type: 'purchase',
                date: { $ifNull: ['$completedAt', '$createdAt'] },
                credits: '$creditsAdded',
                balanceAfter: { $ifNull: ['$balanceAfter', null] },
              },
            },
          ],
        },
      },
      {
        $facet: {
          entries: [
            { $sort: { date: -1, _id: -1 } },
            { $skip: (page - 1) * limit },
            { $limit: limit },
            {
              $lookup: {
                from: this.aiRunModel.collection.name,
                localField: 'aiRun',
                foreignField: '_id',
                pipeline: [{ $project: { propertyAnalysis: 1 } }],
                as: 'run',
              },
            },
            {
              $lookup: {
                from: collection(PropertyAnalysis.name),
                localField: 'run.propertyAnalysis',
                foreignField: '_id',
                pipeline: [
                  {
                    $project: {
                      name: {
                        $ifNull: ['$property.suite_name', '$property.address'],
                      },
                    },
                  },
                ],
                as: 'project',
              },
            },
            {
              $project: {
                type: 1,
                module: 1,
                date: 1,
                credits: 1,
                balanceAfter: 1,
                project: { $ifNull: [{ $first: '$project' }, null] },
              },
            },
          ],
          count: [{ $count: 'total' }],
        },
      },
    ]);
    const total = result?.count[0]?.total ?? 0;
    return {
      message: 'Credit ledger fetched successfully',
      meta: createMeta(page, limit, total),
      data: {
        entries: result?.entries ?? [],
        paginationInfo: createPaginationInfo(page, limit, total),
      },
    };
  }

  // ─── Admin: every user's credit burn ───────────────────
  async getAllUsage(query: CreditUsageQueryDto) {
    const result = await this.list(query, true);
    const [totals] = await this.usageModel.aggregate([
      { $match: result.filter },
      this.totalsStage(),
    ]);
    return {
      message: 'Credit usage fetched successfully',
      meta: result.meta,
      data: {
        tokensPerCredit: this.tokensPerCredit,
        totals: this.totalsOf(totals),
        usage: result.usage,
        paginationInfo: result.paginationInfo,
      },
    };
  }

  /** Credits actually deducted in [from, to); used by the admin dashboard. */
  async creditsConsumed(from?: Date, to?: Date): Promise<number> {
    const createdAt: Record<string, Date> = {};
    if (from) createdAt.$gte = from;
    if (to) createdAt.$lt = to;
    const [row] = await this.usageModel.aggregate([
      { $match: Object.keys(createdAt).length ? { createdAt } : {} },
      { $group: { _id: null, credits: { $sum: '$creditsDeducted' } } },
    ]);
    return row?.credits || 0;
  }

  private async list(
    query: CreditUsageQueryDto & { userId?: string },
    withUser = false,
  ) {
    const page = Number(query.page || 1);
    const limit = Number(query.limit || 10);
    const filter: Record<string, any> = createFilter(undefined, query.date);
    if (query.userId) {
      if (!Types.ObjectId.isValid(query.userId)) {
        throw new HttpException('Invalid user id', HttpStatus.BAD_REQUEST);
      }
      filter.user = new Types.ObjectId(query.userId);
    }
    if (query.module) filter.module = query.module;

    const find = this.usageModel
      .find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit);
    if (withUser) find.populate('user', 'name email role');
    const [usage, total] = await Promise.all([
      find,
      this.usageModel.countDocuments(filter),
    ]);
    return {
      filter,
      usage,
      meta: createMeta(page, limit, total),
      paginationInfo: createPaginationInfo(page, limit, total),
    };
  }

  private totalsStage() {
    return {
      $group: {
        _id: null,
        runs: { $sum: 1 },
        totalTokens: { $sum: '$totalTokens' },
        creditsBurned: { $sum: '$creditsBurned' },
        creditsDeducted: { $sum: '$creditsDeducted' },
      },
    };
  }

  private totalsOf(row?: any) {
    return {
      runs: row?.runs || 0,
      totalTokens: row?.totalTokens || 0,
      creditsBurned: row?.creditsBurned || 0,
      creditsDeducted: row?.creditsDeducted || 0,
    };
  }
}
