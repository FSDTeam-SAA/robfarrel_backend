import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { randomBytes } from 'crypto';
import { Model, Types } from 'mongoose';
import {
  PropertyAnalysis,
  PropertyAnalysisDocument,
} from './schemas/property-analysis.schema';
import { AssetKind } from './schemas/property-asset.schema';
import {
  CreatePropertyAnalysisDto,
  UpdatePropertyAnalysisDto,
} from './dto/property-analysis.dto';
import { QueryPropertyAnalysisDto } from './dto/query-property-analysis.dto';
import { AiRun, AiRunDocument } from '../ai/schemas/ai-run.schema';
import { AdminDashboardService } from '../admin-dashboard/admin-dashboard.service';
import { CloudinaryService } from '../../infrastructure/cloudinary/cloudinary.service';
import { detectFileKind, removeTempFiles } from '../../common/uploads/file-signature.util';

export interface PropertyViewer {
  userId: string | null;
  isAdmin: boolean;
  /** The AI service reading with its shared token */
  isService: boolean;
}

const FINISHED = { $in: ['completed', 'partial'] };
const SHARE_DAYS = 30;
const MAX_ASSETS: Record<AssetKind, number> = {
  main_photo: 5,
  additional_photo: 10,
  floor_plan: 3,
};
/** The AI service fetches photos of at most 20 MB */
const MAX_PHOTO_BYTES = 20 * 1024 * 1024;

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const notFound = () =>
  new HttpException('Property analysis not found', HttpStatus.NOT_FOUND);

@Injectable()
export class PropertyAnalysisService {
  constructor(
    @InjectModel(PropertyAnalysis.name)
    private readonly propertyAnalysisModel: Model<PropertyAnalysisDocument>,
    @InjectModel(AiRun.name) private readonly aiRunModel: Model<AiRunDocument>,
    private readonly adminDashboard: AdminDashboardService,
    private readonly cloudinary: CloudinaryService,
  ) {}

  async create(viewer: PropertyViewer, dto: CreatePropertyAnalysisDto) {
    const { user, ...fields } = dto;
    // Only an admin may create a record on behalf of someone else.
    const owner = viewer.isAdmin && user ? user : viewer.userId;
    const payload: any = { ...fields };
    if (owner && Types.ObjectId.isValid(owner)) payload.user = new Types.ObjectId(owner);

    const created = await this.propertyAnalysisModel.create(payload);
    return {
      message: 'Property analysis created successfully',
      data: withoutShareToken(created.toObject()),
    };
  }

  async findAll(viewer: PropertyViewer, query: QueryPropertyAnalysisDto) {
    const { userId, status, search } = query;
    const filter: Record<string, any> = {};

    if (!viewer.isAdmin && !viewer.isService) {
      filter.user = new Types.ObjectId(viewer.userId as string);
    } else if (userId && Types.ObjectId.isValid(userId)) {
      filter.user = new Types.ObjectId(userId);
    }
    if (status) filter.status = status;
    if (search) {
      const match = { $regex: escapeRegex(search), $options: 'i' };
      filter.$or = [
        { 'property.address': match },
        { 'property.suite_name': match },
        { 'property.state_county': match },
        { 'property.property_type': match },
      ];
    }
    return this.page(viewer, filter, query, 'Property analyses fetched successfully');
  }

  async findByUserId(
    viewer: PropertyViewer,
    userId: string,
    query: QueryPropertyAnalysisDto = {},
  ) {
    if (!viewer.isAdmin && viewer.userId !== userId) {
      throw new HttpException('Access denied', HttpStatus.FORBIDDEN);
    }
    if (!Types.ObjectId.isValid(userId)) {
      throw new HttpException('Invalid user id', HttpStatus.BAD_REQUEST);
    }
    const filter: Record<string, any> = { user: new Types.ObjectId(userId) };
    if (query.status) filter.status = query.status;
    return this.page(viewer, filter, query, 'User property analyses fetched successfully');
  }

  async findById(viewer: PropertyViewer, id: string) {
    const find = this.propertyAnalysisModel.findOne(this.scope(viewer, id));
    if (!viewer.isService) find.populate('user', 'name email role');
    const analysis = await find.lean();
    if (!analysis) throw notFound();
    return { message: 'Property analysis fetched successfully', data: analysis };
  }

  async update(viewer: PropertyViewer, id: string, dto: UpdatePropertyAnalysisDto) {
    const { user, ...fields } = dto;
    const payload: any = { ...fields };
    if (viewer.isAdmin && user && Types.ObjectId.isValid(user)) {
      payload.user = new Types.ObjectId(user);
    }
    const updated = await this.propertyAnalysisModel
      .findOneAndUpdate(this.scope(viewer, id), payload, { new: true, runValidators: false })
      .lean();
    if (!updated) throw notFound();
    return { message: 'Property analysis updated successfully', data: updated };
  }

  async delete(viewer: PropertyViewer, id: string) {
    const deleted = await this.propertyAnalysisModel.findOneAndDelete(this.scope(viewer, id));
    if (!deleted) throw notFound();
    // CloudinaryService.delete never throws, so a storage problem cannot undo the deletion.
    await Promise.all((deleted.assets ?? []).map((a) => this.cloudinary.delete(a.publicId)));
    return { message: 'Property analysis deleted successfully', data: null };
  }

  // ─── AI results ─────────────────────────────────────────
  async renderings(viewer: PropertyViewer, id: string) {
    await this.assertAccess(viewer, id);
    return this.adminDashboard.getAnalysisRenderings(id);
  }

  async market(viewer: PropertyViewer, id: string) {
    await this.assertAccess(viewer, id);
    return this.adminDashboard.getAnalysisMarket(id);
  }

  // ─── Photos and floor plans ─────────────────────────────
  async addAssets(
    viewer: PropertyViewer,
    id: string,
    kind: AssetKind,
    files: Express.Multer.File[],
  ) {
    try {
      if (!files.length) {
        throw new HttpException('At least one file is required', HttpStatus.BAD_REQUEST);
      }
      const analysis = await this.propertyAnalysisModel
        .findOne(this.scope(viewer, id))
        .select('assets')
        .lean();
      if (!analysis) throw notFound();

      const existing = (analysis.assets ?? []).filter((a) => a.kind === kind).length;
      if (existing + files.length > MAX_ASSETS[kind]) {
        throw new HttpException(
          `At most ${MAX_ASSETS[kind]} file(s) are allowed here`,
          HttpStatus.BAD_REQUEST,
        );
      }

      const checked = files.map((file) => {
        const format = detectFileKind(file.path, file.originalname);
        const isImage = format === 'jpeg' || format === 'png';
        if (!format || (kind !== 'floor_plan' && !isImage)) {
          throw new HttpException(
            `${file.originalname}: unsupported file type`,
            HttpStatus.BAD_REQUEST,
          );
        }
        if (kind !== 'floor_plan' && file.size > MAX_PHOTO_BYTES) {
          throw new HttpException(
            `${file.originalname} is larger than 20MB`,
            HttpStatus.BAD_REQUEST,
          );
        }
        return { file, format };
      });

      const assets: any[] = [];
      for (const { file, format } of checked) {
        try {
          const stored = await this.cloudinary.upload(
            file.path,
            `${id}-${kind}-${randomBytes(6).toString('hex')}`,
            'property-assets',
          );
          assets.push({
            _id: new Types.ObjectId(),
            kind,
            url: stored.url,
            publicId: stored.publicId,
            name: file.originalname,
            size: file.size,
            format,
          });
        } catch {
          await Promise.all(assets.map((a) => this.cloudinary.delete(a.publicId)));
          throw new HttpException(
            `${file.originalname} could not be stored. Please try a smaller file.`,
            HttpStatus.BAD_GATEWAY,
          );
        }
      }

      const updated = await this.propertyAnalysisModel
        .findOneAndUpdate(
          this.scope(viewer, id),
          { $push: { assets: { $each: assets } } },
          { new: true },
        )
        .lean();
      if (!updated) {
        await Promise.all(assets.map((a) => this.cloudinary.delete(a.publicId)));
        throw notFound();
      }
      return { message: 'Files uploaded successfully', data: updated.assets ?? [] };
    } finally {
      removeTempFiles(files);
    }
  }

  async removeAsset(viewer: PropertyViewer, id: string, assetId: string) {
    if (!Types.ObjectId.isValid(assetId)) {
      throw new HttpException('Invalid file id', HttpStatus.BAD_REQUEST);
    }
    const before = await this.propertyAnalysisModel
      .findOneAndUpdate(
        this.scope(viewer, id),
        { $pull: { assets: { _id: new Types.ObjectId(assetId) } } },
        { new: false },
      )
      .lean();
    if (!before) throw notFound();
    const removed = (before.assets ?? []).find((a) => String(a._id) === assetId);
    if (!removed) throw new HttpException('File not found', HttpStatus.NOT_FOUND);
    await this.cloudinary.delete(removed.publicId);
    return {
      message: 'File removed successfully',
      data: (before.assets ?? []).filter((a) => String(a._id) !== assetId),
    };
  }

  // ─── Public report link ─────────────────────────────────
  /** Returns the current link while it is valid, otherwise makes a new one. */
  async share(viewer: PropertyViewer, id: string) {
    const analysis = await this.propertyAnalysisModel
      .findOne(this.scope(viewer, id))
      .select('+shareToken shareExpiresAt')
      .lean();
    if (!analysis) throw notFound();
    let { shareToken, shareExpiresAt } = analysis;
    if (!shareToken || !shareExpiresAt || shareExpiresAt.getTime() <= Date.now()) {
      shareToken = randomBytes(32).toString('hex');
      shareExpiresAt = new Date(Date.now() + SHARE_DAYS * 24 * 60 * 60 * 1000);
      await this.propertyAnalysisModel.updateOne(this.scope(viewer, id), {
        $set: { shareToken, shareExpiresAt },
      });
    }
    return {
      message: 'Share link ready',
      data: { token: shareToken, expiresAt: shareExpiresAt },
    };
  }

  async unshare(viewer: PropertyViewer, id: string) {
    const result = await this.propertyAnalysisModel.updateOne(this.scope(viewer, id), {
      $set: { shareToken: null, shareExpiresAt: null },
    });
    if (!result.matchedCount) throw notFound();
    return { message: 'Share link turned off', data: null };
  }

  /** What a link holder sees: the report data, never the owner's email or private notes. */
  async sharedReport(token: string) {
    const gone = () =>
      new HttpException('This link is invalid or has expired', HttpStatus.NOT_FOUND);
    if (!/^[a-f0-9]{64}$/.test(token)) throw gone();
    const analysis: any = await this.propertyAnalysisModel
      .findOne({ shareToken: token, shareExpiresAt: { $gt: new Date() } })
      .populate('user', 'companyName companyLogo')
      .lean();
    if (!analysis) throw gone();

    const id = String(analysis._id);
    const [run, renderings] = await Promise.all([
      this.aiRunModel
        .findOne({ propertyAnalysis: analysis._id, module: 'analysis_run', status: FINISHED })
        .sort({ createdAt: -1 })
        .select('results completedAt createdAt')
        .lean(),
      this.adminDashboard.getAnalysisRenderings(id),
    ]);
    const lease = { ...(analysis.lease_terms ?? {}) };
    for (const field of ['landlord_notes', 'preferred_categories', 'excluded_categories']) {
      delete lease[field];
    }
    const { owner_notes_reply: _private, ...results } = run?.results ?? {};
    return {
      message: 'Shared report fetched successfully',
      data: {
        analysis: {
          _id: id,
          status: analysis.status,
          property: analysis.property,
          space_condition: analysis.space_condition,
          systems: analysis.systems,
          lease_terms: lease,
          assets: (analysis.assets ?? [])
            .filter((a: any) => a.kind !== 'floor_plan')
            .map((a: any) => ({ _id: a._id, kind: a.kind, url: a.url, name: a.name })),
          createdAt: analysis.createdAt,
          updatedAt: analysis.updatedAt,
        },
        preparedBy: {
          companyName: analysis.user?.companyName ?? null,
          companyLogo: analysis.user?.companyLogo || null,
        },
        run: run
          ? { results, completedAt: run.completedAt ?? (run as any).createdAt }
          : null,
        renderings: renderings.data,
        expiresAt: analysis.shareExpiresAt,
      },
    };
  }

  // ─── Helpers ────────────────────────────────────────────
  /** Someone else's record answers 404, so ids cannot be probed. */
  private scope(viewer: PropertyViewer, id: string): Record<string, any> {
    if (!Types.ObjectId.isValid(id)) {
      throw new HttpException('Invalid property analysis ID', HttpStatus.BAD_REQUEST);
    }
    const filter: Record<string, any> = { _id: new Types.ObjectId(id) };
    if (!viewer.isAdmin && !viewer.isService) {
      filter.user = new Types.ObjectId(viewer.userId as string);
    }
    return filter;
  }

  private async assertAccess(viewer: PropertyViewer, id: string) {
    if (!(await this.propertyAnalysisModel.exists(this.scope(viewer, id)))) throw notFound();
  }

  private async page(
    viewer: PropertyViewer,
    filter: Record<string, any>,
    query: QueryPropertyAnalysisDto,
    message: string,
  ) {
    const page = Number(query.page) || 1;
    const limit = Number(query.limit) || 10;
    const find = this.propertyAnalysisModel
      .find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit);
    if (!viewer.isService) find.populate('user', 'name email role');
    const [rows, total] = await Promise.all([
      find.lean(),
      this.propertyAnalysisModel.countDocuments(filter),
    ]);
    const insights = viewer.isService
      ? new Map<string, any>()
      : await this.insights(rows.map((row) => row._id as Types.ObjectId));
    return {
      message,
      data: viewer.isService
        ? rows
        : rows.map((row) => ({
            ...row,
            insight: insights.get(String(row._id)) ?? null,
          })),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) || 1 },
    };
  }

  /** Headline numbers of the newest finished analysis run per property, for lists and the map. */
  private async insights(ids: Types.ObjectId[]) {
    const byId = new Map<string, any>();
    if (!ids.length) return byId;
    const runs = await this.aiRunModel
      .find({ propertyAnalysis: { $in: ids }, module: 'analysis_run', status: FINISHED })
      .sort({ createdAt: -1 })
      .select(
        'propertyAnalysis completedAt results.concepts.concept_id results.concepts.name ' +
          'results.concepts.score results.fit_score.overall_score results.market.location ' +
          'results.cost.concept_id results.cost.low_usd results.cost.high_usd ' +
          'results.cost.base_low_usd results.cost.base_high_usd',
      )
      .lean();

    // Newest rendering per property and concept, used as the card image.
    const covers = new Map<string, string>();
    const renders = await this.aiRunModel
      .find({ propertyAnalysis: { $in: ids }, module: 'visualize', status: FINISHED })
      .sort({ createdAt: -1 })
      .select('propertyAnalysis request.concept_id results.image_urls')
      .lean();
    for (const render of renders) {
      const url = render.results?.image_urls?.[0];
      const key = `${render.propertyAnalysis}:${render.request?.concept_id}`;
      if (url && !covers.has(key)) covers.set(key, url);
    }

    for (const run of runs) {
      const key = String(run.propertyAnalysis);
      if (byId.has(key)) continue;
      const top = Array.isArray(run.results?.concepts) ? run.results.concepts[0] : null;
      const score = run.results?.fit_score?.overall_score ?? top?.score;
      const location = run.results?.market?.location;
      const cost = run.results?.cost;
      byId.set(key, {
        fitScore: typeof score === 'number' ? Math.round(score) : null,
        topConcept: top ? { id: top.concept_id, name: top.name } : null,
        location:
          typeof location?.lat === 'number' && typeof location?.lng === 'number'
            ? { lat: location.lat, lng: location.lng }
            : null,
        cost: cost
          ? {
              lowUsd: cost.low_usd ?? null,
              highUsd: cost.high_usd ?? null,
              baseLowUsd: cost.base_low_usd ?? null,
              baseHighUsd: cost.base_high_usd ?? null,
            }
          : null,
        coverImage: top ? (covers.get(`${key}:${top.concept_id}`) ?? null) : null,
        completedAt: run.completedAt ?? null,
      });
    }
    return byId;
  }
}

function withoutShareToken<T extends Record<string, any>>(doc: T) {
  const { shareToken: _token, ...rest } = doc;
  return rest;
}
