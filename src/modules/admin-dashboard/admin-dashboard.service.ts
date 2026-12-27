import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { User, UserDocument } from '../auth/schemas/user.schema';
import {
  CreditTransaction,
  CreditTransactionDocument,
} from '../credit-purchase/schemas/credit-transaction.schema';
import { RoleType } from '../../common/enums/role.enum';
import { AiService } from '../ai/ai.service';
import { CreditBurnService } from '../ai/credit-burn.service';
import {
  PropertyAnalysis,
  PropertyAnalysisDocument,
} from '../property-analysis/schemas/property-analysis.schema';
import { AiRun, AiRunDocument } from '../ai/schemas/ai-run.schema';
import { AiRunError, failureDetail, failureReason, STALE_RUN_MS } from '../ai/render-report.util';

const toScore = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null;
const toNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;
const FINISHED_RUN = { $in: ['completed', 'partial'] };

const toStrings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
const REPORT_SECTIONS = ['executive_summary', 'market', 'fit', 'cost', 'space_plan', 'risks'] as const;

/** Fit-score result of one concept, with its subscores as a list */
const toFit = (fit: any) =>
  fit
    ? {
        subscores: Object.entries(fit.subscores ?? {}).map(([key, score]) => ({
          key,
          score: toScore(score),
          weight: toNumber(fit.normalized_weights?.[key]),
        })),
        strengths: toStrings(fit.strengths),
        weaknesses: toStrings(fit.weaknesses),
        risks: toStrings(fit.risks),
        reasons: toStrings(fit.reasons),
      }
    : null;

type RunDoc = {
  _id: Types.ObjectId;
  module: string;
  status: string;
  creditsCharged?: number | null;
  aiErrors?: AiRunError[];
  request?: any;
  results?: any;
  promptVersion?: string | null;
  configVersion?: string | null;
  completedAt?: Date | null;
  createdAt?: Date;
};

/** `concepts` results come as an array, or nested in an analysis_run */
const conceptsOf = (run: RunDoc): any[] => {
  const raw = run.module === 'analysis_run' ? run.results?.concepts : run.results;
  if (Array.isArray(raw)) return raw;
  return Array.isArray(raw?.concepts) ? raw.concepts : [];
};

/** What the dashboard says about a rendering request: still running, ready, or failed and why */
const renderingState = (run: RunDoc, forAdmin: boolean) => {
  const age = run.createdAt ? Date.now() - new Date(run.createdAt).getTime() : 0;
  const lost = ['pending', 'running'].includes(run.status) && age > STALE_RUN_MS;
  const status = lost || run.status === 'failed' ? 'failed' : run.status;
  return {
    runId: run._id,
    status: status === 'partial' ? 'completed' : status === 'pending' ? 'running' : status,
    reason:
      status === 'failed'
        ? failureReason(lost ? [{ code: 'timed_out' }] : run.aiErrors)
        : null,
    ...(forAdmin && { detail: status === 'failed' && !lost ? failureDetail(run.aiErrors) : null }),
    requestedAt: run.createdAt ?? null,
  };
};

const MEMBER_ROLES = { $in: [RoleType.LANDLORD, RoleType.TENANT] };
const pct = (current: number, previous: number) =>
  previous === 0 ? (current > 0 ? 100 : 0) : Math.round(((current - previous) / previous) * 1000) / 10;

@Injectable()
export class AdminDashboardService {
  constructor(
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(CreditTransaction.name)
    private readonly txModel: Model<CreditTransactionDocument>,
    private readonly creditBurn: CreditBurnService,
    @InjectModel(PropertyAnalysis.name)
    private readonly analysisModel: Model<PropertyAnalysisDocument>,
    @InjectModel(AiRun.name) private readonly aiRunModel: Model<AiRunDocument>,
    private readonly aiService: AiService,
  ) {}

  // ─── API 1: cards ───────────────────────────────────────
  async getCards() {
    const now = new Date();
    const thisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);

    const [totalUsers, newThisMonth, newLastMonth] = await Promise.all([
      this.userModel.countDocuments({ role: MEMBER_ROLES }),
      this.userModel.countDocuments({ role: MEMBER_ROLES, createdAt: { $gte: thisMonth } }),
      this.userModel.countDocuments({ role: MEMBER_ROLES, createdAt: { $gte: lastMonth, $lt: thisMonth } }),
    ]);

    const [subscribers, newSubscribers] = await Promise.all([
      this.txModel.distinct('user', { status: 'completed' }),
      this.txModel.distinct('user', { status: 'completed', createdAt: { $gte: thisMonth } }),
    ]);

    const revenueOf = async (from: Date, to?: Date) => {
      const [r] = await this.txModel.aggregate([
        { $match: { status: 'completed', createdAt: to ? { $gte: from, $lt: to } : { $gte: from } } },
        { $group: { _id: null, total: { $sum: '$amountPaid' } } },
      ]);
      return r?.total || 0;
    };
    const [revThis, revLast] = await Promise.all([revenueOf(thisMonth), revenueOf(lastMonth, thisMonth)]);
    const [creditsTotal, creditsThis, creditsLast] = await Promise.all([
      this.creditBurn.creditsConsumed(),
      this.creditBurn.creditsConsumed(thisMonth),
      this.creditBurn.creditsConsumed(lastMonth, thisMonth),
    ]);

    return {
      message: 'Dashboard cards fetched successfully',
      data: {
        totalUsers: { value: totalUsers, newThisMonth, momPercent: pct(newThisMonth, newLastMonth) },
        activeSubscribers: { value: subscribers.length, newThisMonth: newSubscribers.length },
        monthlyRevenue: { value: revThis, momPercent: pct(revThis, revLast) },
        creditsConsumed: {
          value: creditsTotal,
          thisMonth: creditsThis,
          momPercent: pct(creditsThis, creditsLast),
        },
      },
    };
  }

  // ─── API 2: charts + recent users ───────────────────────
  async getCharts(range: '7d' | '30d' | '12m' = '12m') {
    const now = new Date();
    const monthly = range === '12m';
    const from = monthly
      ? new Date(now.getFullYear(), now.getMonth() - 11, 1)
      : new Date(now.getFullYear(), now.getMonth(), now.getDate() - (range === '7d' ? 6 : 29));
    const format = monthly ? '%Y-%m' : '%Y-%m-%d';

    const [revenueRaw, usersRaw, recent, baseActive] = await Promise.all([
      this.txModel.aggregate([
        { $match: { status: 'completed', createdAt: { $gte: from } } },
        { $group: { _id: { $dateToString: { format, date: '$createdAt' } }, revenue: { $sum: '$amountPaid' } } },
      ]),
      this.userModel.aggregate([
        { $match: { role: MEMBER_ROLES, isSuspended: { $ne: true }, createdAt: { $gte: from } } },
        { $group: { _id: { $dateToString: { format, date: '$createdAt' } }, count: { $sum: 1 } } },
      ]),
      this.userModel
        .find({ role: MEMBER_ROLES })
        .select('name email role creditBalance isSuspended createdAt')
        .sort({ createdAt: -1 })
        .limit(5),
      this.userModel.countDocuments({
        role: MEMBER_ROLES,
        isSuspended: { $ne: true },
        createdAt: { $lt: from },
      }),
    ]);

    // fill empty buckets so the chart has no gaps
    const buckets: string[] = [];
    const cursor = new Date(from);
    while (cursor <= now) {
      const y = cursor.getFullYear();
      const m = String(cursor.getMonth() + 1).padStart(2, '0');
      const d = String(cursor.getDate()).padStart(2, '0');
      buckets.push(monthly ? `${y}-${m}` : `${y}-${m}-${d}`);
      monthly ? cursor.setMonth(cursor.getMonth() + 1) : cursor.setDate(cursor.getDate() + 1);
    }
    const rev = new Map(revenueRaw.map((r) => [r._id, r.revenue]));
    const usr = new Map(usersRaw.map((r) => [r._id, r.count]));

    // plan column = last completed purchase per recent user
    const purchases = await this.txModel
      .find({ user: { $in: recent.map((u) => u._id) }, status: 'completed' })
      .populate('plan', 'title')
      .sort({ createdAt: -1 });
    const lastPlan = new Map<string, string>();
    purchases.forEach((p: any) => {
      const key = p.user.toString();
      if (!lastPlan.has(key)) lastPlan.set(key, p.plan?.title || null);
    });

    let running = baseActive;
    const activeUsersChart = buckets.map((b) => {
      running += usr.get(b) || 0;
      return { label: b, activeUsers: running };
    });

    return {
      message: 'Dashboard charts fetched successfully',
      data: {
        range,
        revenueChart: buckets.map((b) => ({
          label: b,
          revenue: rev.get(b) || 0,
          profit: rev.get(b) || 0,
        })),
        activeUsersChart,
        recentUsers: recent.map((u) => ({
          _id: u._id,
          name: u.name,
          email: u.email,
          role: u.role,
          plan: lastPlan.get(u._id.toString()) || null,
          credits: u.creditBalance,
          status: u.isSuspended ? 'SUSPENDED' : 'ACTIVE',
        })),
      },
    };
  }

  // ─── API 3: recent analyses ─────────────────────────────
  async getRecentAnalyses(limit = 4) {
    const analyses = await this.analysisModel
      .find()
      .sort({ createdAt: -1 })
      .limit(limit)
      .select('user status property.address property.property_type createdAt')
      .populate<{ user: (UserDocument & { _id: unknown }) | null }>('user', 'name email role')
      .lean();

    // Fit score = latest completed fit_score run, or the fit_score part of a full analysis run
    const runs = await this.aiRunModel
      .find({
        propertyAnalysis: { $in: analyses.map((a) => a._id) },
        module: { $in: ['fit_score', 'analysis_run'] },
        status: { $in: ['completed', 'partial'] },
      })
      .sort({ createdAt: -1 })
      .select('propertyAnalysis module results')
      .lean();

    const scoreByAnalysis = new Map<string, number>();
    for (const run of runs) {
      const key = String(run.propertyAnalysis);
      if (scoreByAnalysis.has(key)) continue;
      const score = toScore(
        run.module === 'fit_score'
          ? run.results?.overall_score
          : run.results?.fit_score?.overall_score,
      );
      if (score !== null) scoreByAnalysis.set(key, score);
    }

    return {
      message: 'Recent analyses fetched successfully',
      data: analyses.map((a) => {
        const user = a.user;
        return {
          _id: a._id,
          user: user ? { _id: user._id, name: user.name, email: user.email } : null,
          type: user?.role === RoleType.TENANT ? 'Business' : 'Property',
          address: a.property?.address ?? null,
          fitScore: scoreByAnalysis.get(String(a._id)) ?? null,
          status: a.status,
          createdAt: (a as { createdAt?: Date }).createdAt,
        };
      }),
    };
  }

  // ─── API 4: AI renderings of one property analysis ──────
  /** `forAdmin` adds the provider's own error text, which owners must not see. */
  async getAnalysisRenderings(id: string, forAdmin = false) {
    if (!Types.ObjectId.isValid(id)) {
      throw new HttpException('Invalid property analysis id', HttpStatus.BAD_REQUEST);
    }
    const analysisId = new Types.ObjectId(id);
    const exists = await this.analysisModel.exists({ _id: analysisId });
    if (!exists) throw new HttpException('Property analysis not found', HttpStatus.NOT_FOUND);

    const runs = (await this.aiRunModel
      .find({
        propertyAnalysis: analysisId,
        $or: [
          {
            module: { $in: ['concepts', 'analysis_run', 'fit_score', 'cost', 'space_plan'] },
            status: FINISHED_RUN,
          },
          // Unfinished and failed renderings too: the dashboard shows what happened to them
          { module: 'visualize' },
        ],
      })
      .sort({ createdAt: -1 })
      .select(
        'module status request results aiErrors promptVersion configVersion completedAt createdAt',
      )
      .lean()) as unknown as RunDoc[];

    // Concepts: newest run that produced a ranked list
    const conceptRun = runs.find(
      (r) => (r.module === 'concepts' || r.module === 'analysis_run') && conceptsOf(r).length,
    );

    // Newest fit score / cost / space plan per concept (runs are newest first)
    const fitByConcept = new Map<string, any>();
    const costByConcept = new Map<string, any>();
    const planByConcept = new Map<string, any>();
    const remember = (map: Map<string, any>, value: any, fallbackConcept?: string) => {
      const key = value?.concept_id ?? fallbackConcept;
      if (key && !map.has(key)) map.set(key, value);
    };
    for (const run of runs) {
      const concept = run.request?.concept_id;
      if (run.module === 'fit_score') remember(fitByConcept, run.results, concept);
      if (run.module === 'cost') remember(costByConcept, run.results, concept);
      if (run.module === 'space_plan') remember(planByConcept, run.results, concept);
      if (run.module === 'analysis_run') {
        if (run.results?.fit_score) remember(fitByConcept, run.results.fit_score, concept);
        if (run.results?.cost) remember(costByConcept, run.results.cost, concept);
        if (run.results?.space_plan) remember(planByConcept, run.results.space_plan, concept);
        // The other recommended concepts carry their own estimate
        for (const item of conceptsOf(run)) {
          if (item.cost) remember(costByConcept, item.cost, item.concept_id);
        }
      }
    }

    const visualizations = runs
      .filter((r) => r.module === 'visualize')
      .map((r) => {
        const urls: string[] = r.results?.image_urls?.length
          ? r.results.image_urls
          : (r.results?.images_base64 ?? []).map((b64: string) => `data:image/png;base64,${b64}`);
        const sources: Array<{ url: string; kind?: string }> = Array.isArray(r.request?.images)
          ? r.request.images
          : [];
        const sourceOf = (index: number) => sources[r.results?.image_sources?.[index] ?? index] ?? sources[0];
        return {
          runId: r._id,
          conceptId: r.request?.concept_id ?? r.results?.concept_id ?? null,
          label: r.results?.label ?? null,
          description: r.results?.architecture_description ?? null,
          images: urls.map((url, index) => ({
            url,
            sourceUrl: sourceOf(index)?.url ?? null,
            sourceKind: sourceOf(index)?.kind ?? null,
          })),
          promptVersion: r.promptVersion ?? null,
          configVersion: r.configVersion ?? null,
          completedAt: r.completedAt ?? r.createdAt ?? null,
        };
      })
      .filter((v) => v.images.length);

    // Newest rendering request per concept, whatever became of it
    const renderingByConcept = new Map<string, any>();
    for (const run of runs) {
      if (run.module === 'visualize') {
        remember(renderingByConcept, renderingState(run, forAdmin), run.request?.concept_id);
      }
    }

    const ranked = conceptRun ? [...conceptsOf(conceptRun)] : [];
    const conceptIds = new Set<string>(ranked.map((c) => c.concept_id).filter(Boolean));
    // A rendered concept that is not in the ranked list still gets a card
    for (const v of visualizations) {
      if (v.conceptId && !conceptIds.has(v.conceptId)) {
        conceptIds.add(v.conceptId);
        ranked.push({ concept_id: v.conceptId, name: null });
      }
    }

    const concepts = ranked.map((c, index) => {
      const conceptId: string = c.concept_id;
      const cost = costByConcept.get(conceptId);
      const plan = planByConcept.get(conceptId);
      const fit = fitByConcept.get(conceptId) ?? c.fit;
      return {
        conceptId,
        rank: index + 1,
        name: c.name ?? null,
        rationale: c.rationale ?? null,
        fitScore: toScore(c.score ?? c.fit?.overall_score ?? fitByConcept.get(conceptId)?.overall_score),
        fit: toFit(fit),
        cost: cost
          ? {
              lowUsd: toNumber(cost.low_usd),
              highUsd: toNumber(cost.high_usd),
              baseLowUsd: toNumber(cost.base_low_usd),
              baseHighUsd: toNumber(cost.base_high_usd),
              creditsUsd: toNumber(cost.credits_usd),
              conditionMultiplier: toNumber(cost.condition_multiplier),
              drivers: Array.isArray(cost.drivers) ? cost.drivers : [],
            }
          : null,
        spacePlan: plan
          ? {
              totalSqft: toNumber(plan.total_sqft),
              zones: Array.isArray(plan.zones) ? plan.zones : [],
              workflowNotes: Array.isArray(plan.workflow_notes) ? plan.workflow_notes : [],
            }
          : null,
        rendering: renderingByConcept.get(conceptId) ?? null,
        visualizations: visualizations.filter((v) => v.conceptId === conceptId),
      };
    });

    return {
      message: 'Analysis renderings fetched successfully',
      data: {
        concepts,
        // Renders that were requested without a concept id
        unassignedVisualizations: visualizations.filter((v) => !v.conceptId),
      },
    };
  }

  // ─── API 5: market & competition of one property analysis ─
  async getAnalysisMarket(id: string) {
    if (!Types.ObjectId.isValid(id)) {
      throw new HttpException('Invalid property analysis id', HttpStatus.BAD_REQUEST);
    }
    const analysisId = new Types.ObjectId(id);
    const exists = await this.analysisModel.exists({ _id: analysisId });
    if (!exists) throw new HttpException('Property analysis not found', HttpStatus.NOT_FOUND);

    const runs = (await this.aiRunModel
      .find({ propertyAnalysis: analysisId, module: { $in: ['market', 'analysis_run'] }, status: FINISHED_RUN })
      .sort({ createdAt: -1 })
      .select('module results completedAt createdAt')
      .lean()) as unknown as RunDoc[];
    const run = runs.find((r) => (r.module === 'market' ? r.results : r.results?.market));
    if (!run) return { message: 'No market analysis for this project yet', data: null };

    const m = run.module === 'market' ? run.results : run.results.market;
    const area = (raw: any) => ({
      totalPopulation: toNumber(raw?.total_population),
      medianHouseholdIncome: toNumber(raw?.median_household_income),
      medianAge: toNumber(raw?.median_age),
      households: toNumber(raw?.households),
    });
    const point = (raw: any) =>
      toNumber(raw?.lat) !== null && toNumber(raw?.lng) !== null ? { lat: raw.lat as number, lng: raw.lng as number } : null;
    const routes: any[] = Array.isArray(m.routes) ? m.routes : [];
    const competitors: any[] = Array.isArray(m.competitors) ? m.competitors : [];

    return {
      message: 'Market analysis fetched successfully',
      data: {
        formattedAddress: m.formatted_address ?? null,
        location: point(m.location),
        acsYear: toNumber(m.demographics?.acs_year),
        tract: area(m.demographics?.tract),
        county: area(m.demographics?.county),
        competitorCountsByRadius: Object.entries(m.competitor_counts_by_radius ?? {})
          // The AI keys rings as "0.5_miles", "1_miles"; parseFloat reads the leading number
          .map(([miles, count]) => ({ miles: parseFloat(miles), count: toNumber(count) ?? 0 }))
          .filter((row) => Number.isFinite(row.miles))
          .sort((a, b) => a.miles - b.miles),
        competitors: competitors.map((c, index) => {
          const route = routes.find((r) => r?.destination_index === index);
          return {
            id: c.place_id ?? String(index),
            name: c.name ?? 'Unnamed business',
            type: c.primary_type ?? null,
            location: point(c.location),
            distanceMeters: toNumber(route?.distance_meters),
            durationSeconds: toNumber(route?.duration_seconds),
          };
        }),
        summary: m.summary ?? null,
        completedAt: run.completedAt ?? run.createdAt ?? null,
      },
    };
  }

  // ─── API 6: latest AI report narrative of one property analysis ─
  async getAnalysisReport(id: string) {
    const analysisId = await this.requireAnalysis(id);
    const runs = (await this.aiRunModel
      .find({ propertyAnalysis: analysisId, module: { $in: ['report', 'analysis_run'] }, status: FINISHED_RUN })
      .sort({ createdAt: -1 })
      .select('module results.report results.executive_summary results.market results.fit results.cost results.space_plan results.risks completedAt createdAt')
      .lean()) as unknown as RunDoc[];
    const narrativeOf = (run: RunDoc) => (run.module === 'report' ? run.results : run.results?.report);
    const run = runs.find((r) => narrativeOf(r));
    if (!run) return { message: 'No report for this project yet', data: null };

    const narrative = narrativeOf(run);
    const text = (key: (typeof REPORT_SECTIONS)[number]): string | null =>
      typeof narrative[key] === 'string' ? narrative[key] : null;
    return {
      message: 'Analysis report fetched successfully',
      data: {
        runId: run._id,
        executiveSummary: text('executive_summary'),
        market: text('market'),
        fit: text('fit'),
        cost: text('cost'),
        spacePlan: text('space_plan'),
        risks: text('risks'),
        completedAt: run.completedAt ?? run.createdAt ?? null,
      },
    };
  }

  // ─── API 7: version history; every run that ranks concepts is a version ─
  async getAnalysisVersions(id: string) {
    const analysisId = await this.requireAnalysis(id);
    await this.expireStaleRuns(analysisId);
    const runs = (await this.aiRunModel
      .find({ propertyAnalysis: analysisId, module: { $in: ['concepts', 'analysis_run'] } })
      .sort({ createdAt: 1 })
      .select('module status results creditsCharged promptVersion configVersion completedAt createdAt')
      .lean()) as unknown as RunDoc[];

    const versions = runs.map((run, index) => {
      const full = run.module === 'analysis_run' ? run.results : null;
      return {
        runId: run._id,
        version: index + 1,
        type: run.module,
        status: run.status,
        creditsCharged: toNumber(run.creditsCharged),
        configVersion: run.configVersion ?? null,
        promptVersion: run.promptVersion ?? null,
        createdAt: run.createdAt ?? null,
        completedAt: run.completedAt ?? null,
        concepts: conceptsOf(run).map((c, rank) => ({
          conceptId: c.concept_id ?? null,
          rank: rank + 1,
          name: c.name ?? null,
          rationale: c.rationale ?? null,
          fitScore: toScore(
            c.score ??
              c.fit?.overall_score ??
              (full?.fit_score?.concept_id === c.concept_id ? full?.fit_score?.overall_score : null),
          ),
        })),
        cost: full?.cost
          ? { lowUsd: toNumber(full.cost.low_usd), highUsd: toNumber(full.cost.high_usd) }
          : null,
      };
    });
    return { message: 'Analysis versions fetched successfully', data: versions.reverse() };
  }

  // ─── API 8: start a new full analysis; its owner is not charged ─
  async rerunAnalysis(id: string, admin: UserDocument) {
    const analysisId = await this.requireAnalysis(id);
    await this.expireStaleRuns(analysisId);
    const active = await this.aiRunModel.exists({
      propertyAnalysis: analysisId,
      module: 'analysis_run',
      status: { $in: ['pending', 'running'] },
      createdAt: { $gte: new Date(Date.now() - STALE_RUN_MS) },
    });
    if (active) {
      throw new HttpException('An analysis is already running for this project', HttpStatus.CONFLICT);
    }
    const analysis = await this.analysisModel.findById(analysisId).select('user').lean();
    const owner = analysis?.user ? await this.userModel.findById(analysis.user) : null;
    return this.aiService.run(owner ?? admin, 'analysis_run', { propertyAnalysisId: id }, admin._id);
  }

  /**
   * Marks runs that never got their callback as failed once they are older than STALE_RUN_MS,
   * so version history stops showing them as in progress. creditsCharged stays null, so a
   * late callback is still applied and charged as usual.
   */
  private async expireStaleRuns(analysisId: Types.ObjectId) {
    await this.aiRunModel.updateMany(
      {
        propertyAnalysis: analysisId,
        status: { $in: ['pending', 'running'] },
        createdAt: { $lt: new Date(Date.now() - STALE_RUN_MS) },
      },
      {
        $set: { status: 'failed', completedAt: new Date() },
        $push: {
          aiErrors: {
            module: 'analysis_run',
            code: 'timed_out',
            message: `No result from the AI service within ${STALE_RUN_MS / 60000} minutes`,
            retryable: true,
          },
        },
      },
    );
  }

  private async requireAnalysis(id: string) {
    if (!Types.ObjectId.isValid(id)) {
      throw new HttpException('Invalid property analysis id', HttpStatus.BAD_REQUEST);
    }
    const analysisId = new Types.ObjectId(id);
    const exists = await this.analysisModel.exists({ _id: analysisId });
    if (!exists) throw new HttpException('Property analysis not found', HttpStatus.NOT_FOUND);
    return analysisId;
  }
}
