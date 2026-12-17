import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { UserDocument } from '../auth/schemas/user.schema';
import {
  PropertyAnalysis,
  PropertyAnalysisDocument,
} from '../property-analysis/schemas/property-analysis.schema';
import { CloudinaryService } from '../../infrastructure/cloudinary/cloudinary.service';
import { RoleType } from '../../common/enums/role.enum';
import {
  createMeta,
  createPaginationInfo,
} from '../../common/utils/pagination.util';
import { AI_MODULES, AiModuleKey } from './ai-modules';
import { AiClientService, AiEnvelope } from './ai-client.service';
import { CreditBurnService } from './credit-burn.service';
import { verifyCallbackSignature } from './credit-burn.util';
import {
  mapPropertyAnalysisToProject,
  mergeProject,
} from './project-mapper.util';
import { AiRun, AiRunDocument } from './schemas/ai-run.schema';
import { AiRunsQueryDto } from './dto/ai.dto';
import { NotificationService } from '../notification/notification.service';
import { NotificationType } from '../../common/enums/notification-type.enum';

const FINAL_STATUSES = ['completed', 'partial', 'failed'];
/** Users are warned when a run takes their balance below this */
const LOW_CREDIT_THRESHOLD = 10;

/**
 * Frontend → backend → AI service → backend (store + burn credits) → frontend.
 * Sync modules finish in one request; async modules (visualize, analysis_run) finish when the
 * AI service posts its signed callback, and the frontend polls GET /ai/runs/:id.
 */
@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);

  constructor(
    @InjectModel(AiRun.name) private readonly aiRunModel: Model<AiRunDocument>,
    @InjectModel(PropertyAnalysis.name)
    private readonly propertyAnalysisModel: Model<PropertyAnalysisDocument>,
    private readonly aiClient: AiClientService,
    private readonly creditBurn: CreditBurnService,
    private readonly cloudinary: CloudinaryService,
    private readonly configService: ConfigService,
    private readonly notifications: NotificationService,
  ) {}

  /** `startedByAdmin` marks a run an admin starts for `user`: no balance check and no charge. */
  async run(
    user: Pick<UserDocument, '_id' | 'role'>,
    key: AiModuleKey,
    dto: Record<string, any>,
    startedByAdmin: Types.ObjectId | null = null,
  ) {
    const definition = AI_MODULES[key];
    const isAsync = definition.mode === 'async';
    if (!this.aiClient.isConfigured) {
      throw new HttpException(
        'AI service is not configured',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    if (isAsync && !this.callbackUrl()) {
      throw new HttpException(
        'Async AI jobs need BACKEND_PUBLIC_URL and AI_CALLBACK_SIGNING_SECRET',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    if (!startedByAdmin) await this.creditBurn.assertCanRun(user._id);

    const runId = new Types.ObjectId();
    const request: Record<string, any> = { request_id: runId.toString() };
    let propertyAnalysisId: Types.ObjectId | null = null;
    if (definition.usesProject) {
      const resolved = await this.resolveProject(
        user,
        dto.propertyAnalysisId,
        dto.project,
      );
      propertyAnalysisId = resolved.propertyAnalysisId;
      request.run_type = user.role === RoleType.TENANT ? 'tenant' : 'landlord';
      request.project = resolved.project;
    }
    for (const field of definition.fields) {
      if (dto[field] !== undefined) request[field] = dto[field];
    }
    if (dto.config_overrides) request.config_overrides = dto.config_overrides;
    if (isAsync) request.callback_url = this.callbackUrl();

    const run = await this.aiRunModel.create({
      _id: runId,
      user: user._id,
      module: key,
      status: 'pending',
      propertyAnalysis: propertyAnalysisId,
      request,
      // A run that already has its charge set is skipped by the credit burn
      ...(startedByAdmin && { startedByAdmin, creditsCharged: 0 }),
    });

    // Set before the AI call: its callback may finish the run before this request ends.
    if (key === 'analysis_run') await this.setPropertyStatus(run, 'in_progress');

    let envelope: AiEnvelope;
    try {
      envelope = await this.aiClient.post(definition.path, request);
    } catch (err) {
      run.status = 'failed';
      run.aiErrors = [
        { module: key, code: 'ai_request_failed', message: errorMessage(err) },
      ];
      run.completedAt = new Date();
      await run.save();
      await this.settlePropertyStatus(run);
      throw err;
    }

    if (isAsync) {
      // Conditional: a fast callback may already have finished the run.
      await this.aiRunModel.updateOne(
        { _id: run._id, status: 'pending' },
        { $set: { status: 'running', jobId: envelope.job_id ?? null } },
      );
      const current = (await this.aiRunModel.findById(run._id)) ?? run;
      return {
        message: 'AI job accepted; poll the run for the result',
        data: this.summary(current),
      };
    }

    await this.applyEnvelope(run, envelope);
    await this.chargeRun(run);
    return { message: `AI ${key} completed`, data: this.summary(run, true) };
  }

  /** Signed result of an async job. Retried deliveries are acknowledged without re-charging. */
  async handleCallback(
    rawBody: Buffer,
    timestamp?: string,
    signature?: string,
  ) {
    const valid = verifyCallbackSignature({
      secret: this.configService.get<string>('ai.callbackSigningSecret'),
      rawBody,
      timestamp,
      signature,
      maxAgeSeconds: this.configService.get<number>('ai.callbackMaxAgeSeconds'),
    });
    if (!valid)
      throw new HttpException(
        'Invalid callback signature',
        HttpStatus.UNAUTHORIZED,
      );

    let envelope: AiEnvelope;
    try {
      envelope = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new HttpException(
        'Callback body is not JSON',
        HttpStatus.BAD_REQUEST,
      );
    }
    if (!Types.ObjectId.isValid(envelope?.request_id)) {
      throw new HttpException('Unknown request_id', HttpStatus.NOT_FOUND);
    }
    const run = await this.aiRunModel.findById(envelope.request_id);
    if (!run)
      throw new HttpException('Unknown request_id', HttpStatus.NOT_FOUND);

    if (!(FINAL_STATUSES.includes(run.status) && run.creditsCharged !== null)) {
      if (run.module === 'visualize')
        await this.storeVisualizations(run, envelope);
      await this.applyEnvelope(run, envelope);
      await this.chargeRun(run);
      await this.settlePropertyStatus(run);
      await this.notifyRun(run);
      // Not awaited: the AI service is waiting for this callback's response.
      void this.renderTopConcepts(run);
    }
    return {
      message: 'Callback received',
      data: { received: true, runId: run._id },
    };
  }

  async getRun(user: UserDocument, id: string) {
    if (!Types.ObjectId.isValid(id)) {
      throw new HttpException('Invalid run id', HttpStatus.BAD_REQUEST);
    }
    const filter: Record<string, any> = { _id: id };
    if (user.role !== RoleType.ADMIN) filter.user = user._id;
    const run = await this.aiRunModel.findOne(filter);
    if (!run) throw new HttpException('AI run not found', HttpStatus.NOT_FOUND);
    return {
      message: 'AI run fetched successfully',
      data: this.summary(run, true),
    };
  }

  async listRuns(user: UserDocument, query: AiRunsQueryDto) {
    const page = Number(query.page || 1);
    const limit = Number(query.limit || 10);
    const filter: Record<string, any> = { user: user._id };
    if (query.module) filter.module = query.module;
    if (query.status) filter.status = query.status;
    if (query.propertyAnalysisId) {
      filter.propertyAnalysis = new Types.ObjectId(query.propertyAnalysisId);
    }
    const [runs, total] = await Promise.all([
      this.aiRunModel
        .find(filter)
        .select(
          'module status jobId propertyAnalysis totalTokens creditsCharged createdAt completedAt ' +
            'results.concepts.concept_id results.concepts.name results.concepts.score ' +
            'results.fit_score.overall_score request.concept_id',
        )
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      this.aiRunModel.countDocuments(filter),
    ]);
    return {
      message: 'AI runs fetched successfully',
      meta: createMeta(page, limit, total),
      data: {
        runs: runs.map((run) => this.listItem(run)),
        paginationInfo: createPaginationInfo(page, limit, total),
      },
    };
  }

  private async resolveProject(
    user: Pick<UserDocument, '_id' | 'role'>,
    propertyAnalysisId?: string,
    project?: Record<string, any>,
  ) {
    let base: Record<string, any> = {};
    let analysisId: Types.ObjectId | null = null;
    if (propertyAnalysisId) {
      const analysis = await this.propertyAnalysisModel
        .findById(propertyAnalysisId)
        .lean();
      // Someone else's property answers 404, the same as a missing one.
      if (!analysis || String(analysis.user) !== String(user._id))
        throw new HttpException(
          'Property analysis not found',
          HttpStatus.NOT_FOUND,
        );
      base = mapPropertyAnalysisToProject(analysis);
      analysisId = analysis._id as Types.ObjectId;
    } else if (!project) {
      throw new HttpException(
        'propertyAnalysisId or project is required',
        HttpStatus.BAD_REQUEST,
      );
    }
    return {
      project: mergeProject(base, project),
      propertyAnalysisId: analysisId,
    };
  }

  private async applyEnvelope(run: AiRunDocument, envelope: AiEnvelope) {
    const status = FINAL_STATUSES.includes(envelope.status)
      ? envelope.status
      : 'failed';
    const usage = Array.isArray(envelope.usage) ? envelope.usage : [];
    run.status = status as AiRunDocument['status'];
    run.results = envelope.results ?? null;
    run.aiErrors = [...(run.aiErrors ?? []), ...(envelope.errors ?? [])];
    run.usage = usage;
    // Older AI builds omit total_tokens; fall back to summing usage[].
    run.totalTokens = Number.isFinite(envelope.total_tokens)
      ? envelope.total_tokens
      : usage.reduce(
          (sum, item) =>
            sum + (item.input_tokens || 0) + (item.output_tokens || 0),
          0,
        );
    run.jobId = envelope.job_id ?? run.jobId ?? null;
    run.configVersion = envelope.config_version ?? null;
    run.promptVersion = envelope.prompt_version ?? null;
    run.completedAt = new Date();
    run.markModified('results');
    run.markModified('usage');
    await run.save();
  }

  /** Burn the run's credits and warn once when the balance drops below the threshold. */
  private async chargeRun(run: AiRunDocument) {
    const usage = await this.creditBurn.chargeRun(run);
    if (
      !usage ||
      usage.balanceBefore < LOW_CREDIT_THRESHOLD ||
      usage.balanceAfter >= LOW_CREDIT_THRESHOLD
    )
      return;
    const message = `You have ${usage.balanceAfter} credit(s) left. Top up to keep running analyses.`;
    await this.notifications.create({
      user: run.user,
      refId: run._id,
      type: NotificationType.LOW_CREDIT,
      title: 'Low Credit Balance',
      message,
    });
    void this.notifications.emailUser(run.user, 'lowCredit', 'Your credit balance is low', [
      message,
    ]);
  }

  /**
   * After an analysis ends the property is completed when it has results to show (from this run or
   * an earlier one), otherwise a draft again so its owner can correct the details.
   */
  private async settlePropertyStatus(run: AiRunDocument) {
    if (run.module !== 'analysis_run' || !run.propertyAnalysis) return;
    const hasResults = await this.aiRunModel.exists({
      propertyAnalysis: run.propertyAnalysis,
      module: 'analysis_run',
      status: { $in: ['completed', 'partial'] },
    });
    await this.setPropertyStatus(run, hasResults ? 'completed' : 'draft');
  }

  private async setPropertyStatus(run: AiRunDocument, status: string) {
    if (!run.propertyAnalysis) return;
    await this.propertyAnalysisModel.updateOne(
      { _id: run.propertyAnalysis },
      { $set: { status } },
    );
  }

  /** After an analysis, render its top concepts from the property's main photo. Never throws. */
  private async renderTopConcepts(run: AiRunDocument) {
    const limit = this.configService.get<number>('ai.autoRenderConcepts') ?? 0;
    const finished = run.status === 'completed' || run.status === 'partial';
    const concepts: any[] = Array.isArray(run.results?.concepts) ? run.results.concepts : [];
    if (run.module !== 'analysis_run' || !finished || !limit || !concepts.length) return;
    if (!run.propertyAnalysis) return;
    try {
      const analysis = await this.propertyAnalysisModel.findById(run.propertyAnalysis).lean();
      const photo = analysis?.assets?.find((asset) => asset.kind === 'main_photo');
      if (!photo) return;
      // Claimed atomically, so two deliveries of the same callback cannot render twice.
      const claim = await this.aiRunModel.updateOne(
        { _id: run._id, autoRendered: null },
        { $set: { autoRendered: true } },
      );
      if (!claim.modifiedCount) return;

      const role = run.request?.run_type === 'tenant' ? RoleType.TENANT : RoleType.LANDLORD;
      for (const concept of concepts.slice(0, limit)) {
        await this.run({ _id: run.user as any, role }, 'visualize', {
          propertyAnalysisId: String(run.propertyAnalysis),
          concept_id: concept.concept_id,
          images: [{ url: photo.url, kind: 'space_photo', image_id: String(photo._id) }],
        });
      }
    } catch (err) {
      this.logger.warn(`Automatic renderings stopped for run ${run._id}: ${errorMessage(err)}`);
    }
  }

  /** Move base64 renders to Cloudinary so MongoDB stores URLs, not megabytes of image data. */
  private async storeVisualizations(run: AiRunDocument, envelope: AiEnvelope) {
    const images: string[] = envelope.results?.images_base64 ?? [];
    if (!images.length) return;
    try {
      const uploaded = await Promise.all(
        images.map((data, index) =>
          this.cloudinary.upload(
            `data:image/png;base64,${data}`,
            `${run._id}-${index + 1}`,
            'ai-visualizations',
          ),
        ),
      );
      envelope.results = {
        ...envelope.results,
        images_base64: [],
        image_urls: uploaded.map((item) => item.url),
      };
    } catch (err) {
      this.logger.error(
        `Visualization upload failed for run ${run._id}: ${errorMessage(err)}`,
      );
      envelope.errors = [
        ...(envelope.errors ?? []),
        {
          module: 'visualize_storage',
          code: 'upload_failed',
          message:
            'Rendered images could not be stored; base64 images were kept.',
          retryable: true,
        },
      ];
    }
  }

  private callbackUrl(): string | null {
    const publicUrl = this.configService.get<string>('ai.publicUrl');
    const secret = this.configService.get<string>('ai.callbackSigningSecret');
    return publicUrl && secret ? `${publicUrl}/api/v1/ai/callback` : null;
  }

  private async notifyRun(run: AiRunDocument) {
    if (run.module !== 'analysis_run' && run.module !== 'visualize') return;
    try {
      const analysis: any = run.propertyAnalysis
        ? await this.propertyAnalysisModel
            .findById(run.propertyAnalysis)
            .select('address property.address')
            .lean()
        : null;
      const address = analysis?.property?.address || analysis?.address;
      const place = address ? ` for ${address}` : '';
      const isAnalysis = run.module === 'analysis_run';
      const ok = run.status === 'completed' || run.status === 'partial';

      if (!ok) {
        // The user did not start this run, so a failure is not theirs to retry
        if (run.startedByAdmin) return;
        await this.notifications.create({
          user: run.user,
          refId: run._id,
          type: NotificationType.AI_RUN_FAILED,
          title: isAnalysis ? 'Property Analysis Failed' : 'AI Concept Renderings Failed',
          message: `We could not complete your ${isAnalysis ? 'analysis' : 'renderings'}${place}. Please try again.`,
        });
        return;
      }

      if (isAnalysis) {
        await this.notifications.create({
          user: run.user,
          refId: run._id,
          type: NotificationType.ANALYSIS_READY,
          title: 'Property Analysis Ready',
          message: `Your analysis${place} is complete.`,
        });
        void this.notifications.emailUser(
          run.user,
          'analysisCompleted',
          'Your property analysis is ready',
          [`Your analysis${place} is complete. Open your dashboard to see the results.`],
        );
      } else {
        const count = (run.results?.image_urls ?? run.results?.images_base64 ?? []).length;
        await this.notifications.create({
          user: run.user,
          refId: run._id,
          type: NotificationType.RENDERINGS_READY,
          title: 'AI Concept Renderings Generated',
          message: `${count} visualization${count === 1 ? ' is' : 's are'} ready${place}.`,
        });
      }
    } catch (err) {
      this.logger.error(`Run notification failed: ${errorMessage(err)}`);
    }
  }

  /** List row: the run plus the headline numbers the version history shows. */
  private listItem(run: AiRunDocument) {
    const concepts = run.results?.concepts;
    const top = Array.isArray(concepts) ? concepts[0] : null;
    const score = run.results?.fit_score?.overall_score ?? top?.score;
    return {
      ...this.summary(run),
      completedAt: run.completedAt ?? null,
      conceptId: run.request?.concept_id ?? null,
      topConcept: top ? { id: top.concept_id, name: top.name } : null,
      fitScore: typeof score === 'number' ? Math.round(score) : null,
    };
  }

  private summary(run: AiRunDocument, withResults = false) {
    return {
      runId: run._id,
      module: run.module,
      status: run.status,
      jobId: run.jobId ?? null,
      propertyAnalysis: run.propertyAnalysis ?? null,
      totalTokens: run.totalTokens,
      creditsCharged: run.creditsCharged ?? null,
      ...(withResults && {
        results: run.results ?? null,
        errors: run.aiErrors ?? [],
        usage: run.usage ?? [],
        configVersion: run.configVersion ?? null,
        promptVersion: run.promptVersion ?? null,
        completedAt: run.completedAt ?? null,
      }),
      createdAt: (run as any).createdAt,
    };
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof HttpException) return String(err.message);
  return err instanceof Error ? err.message : String(err);
}
