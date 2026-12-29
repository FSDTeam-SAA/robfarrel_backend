import { HttpException } from '@nestjs/common';
import { Types } from 'mongoose';
import { AiService } from './ai.service';
import { CreditBurnService } from './credit-burn.service';
import { signCallback } from './credit-burn.util';
import { RoleType } from '../../common/enums/role.enum';

// ─── Minimal in-memory stand-ins for the Mongoose models ─────────────

const matches = (doc: any, filter: Record<string, any>) =>
  Object.entries(filter).every(([key, expected]) => {
    const actual = key.split('.').reduce((value, part) => value?.[part], doc);
    if (expected && typeof expected === 'object' && '$in' in expected) {
      return expected.$in.includes(actual);
    }
    if (expected && typeof expected === 'object' && '$gt' in expected) {
      return actual > expected.$gt;
    }
    if (expected && typeof expected === 'object' && '$gte' in expected) {
      return actual >= expected.$gte;
    }
    if (expected && typeof expected === 'object' && '$size' in expected) {
      return actual?.length === expected.$size;
    }
    if (expected === null) return actual === null || actual === undefined;
    return String(actual) === String(expected);
  });

class FakeRunModel {
  docs = new Map<string, any>();

  async create(data: any) {
    const store = this.docs;
    const doc: any = {
      aiErrors: [],
      usage: [],
      totalTokens: 0,
      creditsCharged: null,
      jobId: null,
      ...data,
      createdAt: new Date(),
      markModified: () => undefined,
      async save() {
        store.set(String(this._id), this);
        return this;
      },
    };
    store.set(String(doc._id), doc);
    return doc;
  }

  async findById(id: any) {
    return this.docs.get(String(id)) ?? null;
  }

  async findOne(filter: any) {
    return [...this.docs.values()].find((doc) => matches(doc, filter)) ?? null;
  }

  /** Awaitable like a Mongoose query; sort and select change nothing the tests look at. */
  find(filter: any): any {
    let found = [...this.docs.values()].filter((doc) => matches(doc, filter));
    const query: any = {
      sort: () => query,
      select: () => query,
      lean: () => query,
      limit: (count: number) => {
        found = found.slice(0, count);
        return query;
      },
      then: (resolve: any, reject: any) => Promise.resolve(found).then(resolve, reject),
    };
    return query;
  }

  async exists(filter: any) {
    return this.findOne(filter);
  }

  /** Match and write in one step, like MongoDB's atomic update. */
  async updateOne(filter: any, update: any) {
    const doc = [...this.docs.values()].find((item) => matches(item, filter));
    if (doc) {
      Object.assign(doc, update.$set);
      for (const [key, value] of Object.entries(update.$push ?? {})) {
        doc[key] = [...(doc[key] ?? []), value];
      }
    }
    return { modifiedCount: doc ? 1 : 0 };
  }

  async findOneAndUpdate(filter: any, update: any) {
    const doc = await this.findOne(filter);
    if (doc) Object.assign(doc, update.$set);
    return doc;
  }
}

class FakeUserModel {
  constructor(public balances: Record<string, number>) {}

  findById(id: any) {
    const balance = this.balances[String(id)];
    const result =
      balance === undefined ? null : { _id: id, creditBalance: balance };
    return { select: async () => result };
  }

  /** Emulates the $max/$subtract pipeline; returns the pre-update document. */
  async findOneAndUpdate(filter: any, pipeline: any[]) {
    const id = String(filter._id);
    const before = this.balances[id] ?? 0;
    const credits = pipeline[0].$set.creditBalance.$max[1].$subtract[1];
    this.balances[id] = Math.max(0, before - credits);
    return { _id: id, creditBalance: before };
  }
}

class FakeUsageModel {
  rows: any[] = [];
  async create(row: any) {
    this.rows.push(row);
    return row;
  }
}

// ─── Fixtures ─────────────────────────────────────────────────────────

const CONFIG: Record<string, any> = {
  'ai.serviceUrl': 'https://ai.test',
  'ai.internalSecret': 'internal',
  'ai.callbackSigningSecret': 'cb-secret',
  'ai.publicUrl': 'https://backend.test',
  'ai.tokensPerCredit': 1000,
  'ai.minCreditsToRun': 1,
  'ai.callbackMaxAgeSeconds': 300,
  'ai.autoRenderConcepts': 3,
};
const configService: any = { get: (key: string) => CONFIG[key] };

const analysisId = new Types.ObjectId();
const userId = new Types.ObjectId();
const user: any = { _id: userId, role: RoleType.TENANT };

function setup(balance = 10, aiResponse: any = {}, assets: any[] = []) {
  const runs = new FakeRunModel();
  const users = new FakeUserModel({ [String(userId)]: balance });
  const usage = new FakeUsageModel();
  const creditBurn = new CreditBurnService(
    users as any,
    runs as any,
    usage as any,
    configService,
  );
  const aiClient = {
    isConfigured: true,
    post: jest.fn(
      async (_path: string, _body: any): Promise<any> => aiResponse,
    ),
  };
  const analyses = {
    updateOne: jest.fn(async (..._args: any[]) => ({ modifiedCount: 1 })),
    findById: () => ({
      select: () => ({ lean: async () => null }),
      lean: async () => ({
        _id: analysisId,
        user: userId,
        assets,
        property: {
          address: '1015 S Congress Ave',
          state_county: 'Texas / Travis County',
        },
      }),
    }),
  };
  const cloudinary = {
    upload: jest.fn(async (_data: string, publicId: string) => ({
      url: `https://res.cloudinary.com/x/${publicId}.png`,
      publicId,
    })),
  };
  const notifications = {
    create: jest.fn(async (_input: any) => ({})),
    emailUser: jest.fn(async () => undefined),
  };
  const service = new AiService(
    runs as any,
    analyses as any,
    aiClient as any,
    creditBurn,
    cloudinary as any,
    configService,
    notifications as any,
  );
  return { service, analyses, runs, users, usage, aiClient, cloudinary, notifications };
}

const envelope = (requestId: string, overrides: any = {}) => ({
  request_id: requestId,
  status: 'completed',
  results: { score: 81 },
  errors: [],
  usage: [{ provider: 'anthropic', input_tokens: 2000, output_tokens: 500 }],
  total_tokens: 2500,
  config_version: 'cfg',
  prompt_version: 'pv',
  ...overrides,
});

function signed(body: any) {
  const raw = Buffer.from(JSON.stringify(body));
  const ts = String(Math.floor(Date.now() / 1000));
  return { raw, ts, sig: signCallback('cb-secret', ts, raw) };
}

// ─── Tests ────────────────────────────────────────────────────────────

describe('AiService sync runs', () => {
  it('scores a single concept with the market of the last analysis, if the address is the same', async () => {
    const ctx = setup(10);
    ctx.aiClient.post.mockImplementation(async (_path: string, body: any) =>
      envelope(body.request_id),
    );
    const market = { competitor_concept_id: 'coffee_shop' };
    const last = await ctx.runs.create({
      _id: new Types.ObjectId(),
      propertyAnalysis: analysisId,
      module: 'analysis_run',
      status: 'completed',
      request: { project: { address: '1015 S Congress Ave, Travis County, Texas' } },
      results: { market },
    });
    const dto = { propertyAnalysisId: String(analysisId), concept_id: 'pizza_restaurant' };
    const sent = () => ctx.aiClient.post.mock.calls.at(-1)?.[1];

    await ctx.service.run(user, 'fit_score', dto);
    expect(sent().market_snapshot).toEqual(market);

    last.request.project.address = 'Somewhere else';
    await ctx.service.run(user, 'fit_score', dto);
    expect(sent()).not.toHaveProperty('market_snapshot');
  });

  it('forwards the mapped project, stores the result and burns credits from total_tokens', async () => {
    const ctx = setup(10);
    ctx.aiClient.post.mockImplementation(async (_path: string, body: any) =>
      envelope(body.request_id),
    );

    const response = await ctx.service.run(user, 'fit_score', {
      propertyAnalysisId: String(analysisId),
      project: { sqft: 3000 },
      concept_id: 'coffee_shop',
      ignored_field: 'x',
    });

    const [path, sent] = ctx.aiClient.post.mock.calls[0] as any[];
    expect(path).toBe('/v1/fit-score');
    expect(sent).toEqual({
      request_id: expect.any(String),
      run_type: 'tenant',
      project: {
        project_id: String(analysisId),
        address: '1015 S Congress Ave, Travis County, Texas',
        state_code: 'TX',
        sqft: 3000,
      },
      concept_id: 'coffee_shop',
    });
    expect(response.data).toMatchObject({
      status: 'completed',
      totalTokens: 2500,
      creditsCharged: 3,
      results: { score: 81 },
    });
    expect(ctx.users.balances[String(userId)]).toBe(7);
    expect(ctx.usage.rows).toEqual([
      expect.objectContaining({
        totalTokens: 2500,
        tokensPerCredit: 1000,
        creditsBurned: 3,
        creditsDeducted: 3,
        balanceBefore: 10,
        balanceAfter: 7,
      }),
    ]);
  });

  it('rejects with 402 before calling the AI service when the balance is too low', async () => {
    const ctx = setup(0);
    await expect(
      ctx.service.run(user, 'market', {
        propertyAnalysisId: String(analysisId),
      }),
    ).rejects.toMatchObject({ status: 402 });
    expect(ctx.aiClient.post).not.toHaveBeenCalled();
    expect(ctx.runs.docs.size).toBe(0);
  });

  async function addHistory(ctx: ReturnType<typeof setup>, module: string, tokens: number) {
    for (let i = 0; i < 3; i += 1) {
      await ctx.runs.create({
        _id: new Types.ObjectId(),
        user: new Types.ObjectId(),
        module,
        status: 'completed',
        request: { images: [{}] },
        totalTokens: tokens,
        creditsCharged: 1,
      });
    }
  }

  it('asks for what past analyses cost, not just one credit', async () => {
    const ctx = setup(10);
    await addHistory(ctx, 'analysis_run', 18_000);
    const start = () => ctx.service.run(user, 'analysis_run', { project: { sqft: 2000 } });
    await expect(start()).rejects.toMatchObject({ status: 402 });
    expect(ctx.aiClient.post).not.toHaveBeenCalled();
    ctx.users.balances[String(userId)] = 18;
    await expect(start()).resolves.toBeDefined();
  });

  it('leaves demo runs without tokens out of the estimate', async () => {
    const ctx = setup(10);
    await addHistory(ctx, 'analysis_run', 0);
    await addHistory(ctx, 'analysis_run', 18_000);
    await expect(
      ctx.service.run(user, 'analysis_run', { project: { sqft: 2000 } }),
    ).rejects.toMatchObject({ status: 402 });
  });

  it('sets credits aside for runs that are still going', async () => {
    const ctx = setup(25);
    await addHistory(ctx, 'analysis_run', 18_000);
    ctx.aiClient.post.mockImplementation(async (_p: string, body: any) => ({
      request_id: body.request_id,
      job_id: 'job-1',
      status: 'accepted',
    }));
    const start = () => ctx.service.run(user, 'analysis_run', { project: { sqft: 2000 } });
    await start();
    await expect(start()).rejects.toMatchObject({ status: 402 });
    ctx.users.balances[String(userId)] = 36;
    await expect(start()).resolves.toBeDefined();
  });

  it('does not charge a failed run', async () => {
    const ctx = setup(10);
    ctx.aiClient.post.mockImplementation(async (_p: string, body: any) =>
      envelope(body.request_id, {
        status: 'failed',
        results: null,
        total_tokens: 900,
      }),
    );
    const response = await ctx.service.run(user, 'cost', {
      project: { sqft: 1200 },
    });
    expect(response.data).toMatchObject({
      status: 'failed',
      creditsCharged: 0,
    });
    expect(ctx.users.balances[String(userId)]).toBe(10);
    expect(ctx.usage.rows).toHaveLength(0);
  });

  it('records an AI transport failure on the run and rethrows', async () => {
    const ctx = setup(10);
    ctx.aiClient.post.mockRejectedValue(
      new HttpException('AI service is unreachable', 502),
    );
    await expect(
      ctx.service.run(user, 'cost', { project: { sqft: 1 } }),
    ).rejects.toThrow('unreachable');
    const [run] = [...ctx.runs.docs.values()];
    expect(run.status).toBe('failed');
    expect(ctx.users.balances[String(userId)]).toBe(10);
  });

  it("answers 404 for someone else's property without calling the AI service", async () => {
    const ctx = setup(10);
    const stranger: any = { _id: new Types.ObjectId(), role: RoleType.LANDLORD };
    ctx.users.balances[String(stranger._id)] = 10;
    await expect(
      ctx.service.run(stranger, 'market', { propertyAnalysisId: String(analysisId) }),
    ).rejects.toMatchObject({ status: 404 });
    expect(ctx.aiClient.post).not.toHaveBeenCalled();
  });

  it('requires a project source for project-based modules', async () => {
    const ctx = setup(10);
    await expect(ctx.service.run(user, 'market', {})).rejects.toMatchObject({
      status: 400,
    });
  });

  it('sends property_match without run_type or project', async () => {
    const ctx = setup(10);
    ctx.aiClient.post.mockImplementation(async (_p: string, body: any) =>
      envelope(body.request_id),
    );
    await ctx.service.run(user, 'property_match', {
      requirements: { min_sqft: 1000 },
      limit: 5,
    });
    const [, sent] = ctx.aiClient.post.mock.calls[0] as any[];
    expect(sent).toEqual({
      request_id: expect.any(String),
      requirements: { min_sqft: 1000 },
      limit: 5,
    });
  });
});

describe('AiService async runs and callbacks', () => {
  async function startVisualization(ctx: ReturnType<typeof setup>) {
    ctx.aiClient.post.mockImplementation(async (_p: string, body: any) => ({
      request_id: body.request_id,
      job_id: 'job-1',
      status: 'accepted',
      total_tokens: 0,
    }));
    const accepted = await ctx.service.run(user, 'visualize', {
      project: { sqft: 2000 },
      images: [
        { url: 'https://res.cloudinary.com/x/space.jpg', kind: 'space_photo' },
      ],
    });
    const [, sent] = ctx.aiClient.post.mock.calls[0] as any[];
    return { accepted, requestId: sent.request_id, sent };
  }

  it('accepts the job without charging, then charges once when the signed callback lands', async () => {
    const ctx = setup(10);
    const { accepted, requestId, sent } = await startVisualization(ctx);
    expect(sent.callback_url).toBe('https://backend.test/api/v1/ai/callback');
    expect(accepted.data).toMatchObject({
      status: 'running',
      jobId: 'job-1',
      creditsCharged: null,
    });
    expect(ctx.users.balances[String(userId)]).toBe(10);

    const body = envelope(requestId, {
      job_id: 'job-1',
      results: {
        images_base64: ['AAAA', 'BBBB'],
        architecture_description: 'x',
      },
      total_tokens: 4200,
    });
    const { raw, ts, sig } = signed(body);
    await ctx.service.handleCallback(raw, ts, sig);
    await ctx.service.handleCallback(raw, ts, sig); // retried delivery

    const run = await ctx.runs.findById(requestId);
    expect(run.status).toBe('completed');
    expect(run.creditsCharged).toBe(5);
    expect(run.results.image_urls).toHaveLength(2);
    expect(run.results.images_base64).toEqual([]);
    expect(ctx.cloudinary.upload).toHaveBeenCalledTimes(2);
    expect(ctx.users.balances[String(userId)]).toBe(5);
    expect(ctx.usage.rows).toHaveLength(1);
  });

  it('never charges a run an admin started, even with an empty balance', async () => {
    const ctx = setup(0);
    ctx.aiClient.post.mockImplementation(async (_p: string, body: any) => ({
      request_id: body.request_id,
      job_id: 'job-2',
      status: 'accepted',
    }));
    const adminId = new Types.ObjectId();
    const { data } = await ctx.service.run(
      user,
      'analysis_run',
      { project: { sqft: 2000 } },
      adminId,
    );
    const { raw, ts, sig } = signed(envelope(String(data.runId)));
    await ctx.service.handleCallback(raw, ts, sig);

    const run = await ctx.runs.findById(data.runId);
    expect(run).toMatchObject({
      status: 'completed',
      creditsCharged: 0,
      startedByAdmin: adminId,
    });
    expect(ctx.usage.rows).toHaveLength(0);
  });

  it('rejects an unsigned or tampered callback', async () => {
    const ctx = setup(10);
    const { requestId } = await startVisualization(ctx);
    const { raw, ts } = signed(envelope(requestId));
    await expect(
      ctx.service.handleCallback(raw, ts, 'sha256=bad'),
    ).rejects.toMatchObject({
      status: 401,
    });
    expect(ctx.users.balances[String(userId)]).toBe(10);
  });

  async function finishAnalysis(ctx: ReturnType<typeof setup>, deliveries = 1) {
    ctx.aiClient.post.mockImplementation(async (_p: string, body: any) => ({
      request_id: body.request_id,
      job_id: 'job-1',
      status: 'accepted',
    }));
    await ctx.service.run(user, 'analysis_run', { propertyAnalysisId: String(analysisId) });
    const requestId = (ctx.aiClient.post.mock.calls[0] as any[])[1].request_id;
    const concepts = ['a', 'b', 'c', 'd'].map((id) => ({ concept_id: id, name: id, score: 80 }));
    const { raw, ts, sig } = signed(envelope(requestId, { results: { concepts } }));
    await Promise.all(
      Array.from({ length: deliveries }, () => ctx.service.handleCallback(raw, ts, sig)),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    return ctx.aiClient.post.mock.calls.filter(([path]: any[]) => path === '/v1/visualize');
  }

  it('renders the top three concepts once from the main photo', async () => {
    const photo = { _id: 'p1', kind: 'main_photo', url: 'https://res.cloudinary.com/x/a.jpg' };
    const renders = await finishAnalysis(setup(50, {}, [photo]), 2);
    expect(renders.map(([, body]: any[]) => body.concept_id)).toEqual(['a', 'b', 'c']);
    expect((renders[0] as any[])[1].images).toEqual([
      { url: photo.url, kind: 'space_photo', image_id: 'p1' },
    ]);
  });

  const PHOTO = { _id: 'p1', kind: 'main_photo', url: 'https://res.cloudinary.com/x/a.jpg' };
  const renderRuns = (ctx: ReturnType<typeof setup>) =>
    [...ctx.runs.docs.values()].filter((run) => run.module === 'visualize');
  const renderNotices = (ctx: ReturnType<typeof setup>) =>
    ctx.notifications.create.mock.calls
      .map(([notice]) => notice)
      .filter((notice) => /Rendering/.test(notice.title));

  async function deliver(ctx: ReturnType<typeof setup>, run: any, overrides: any = {}) {
    const { raw, ts, sig } = signed(
      envelope(String(run._id), { results: { images_base64: ['AAAA'] }, ...overrides }),
    );
    await ctx.service.handleCallback(raw, ts, sig);
  }

  it('sends one notification for all renderings, naming the failed concept and the reason', async () => {
    const ctx = setup(50, {}, [PHOTO]);
    await finishAnalysis(ctx);
    const [a, b, c] = renderRuns(ctx);
    await deliver(ctx, a);
    await deliver(ctx, b);
    expect(renderNotices(ctx)).toHaveLength(0);
    await deliver(ctx, c, {
      status: 'failed',
      results: null,
      errors: [{ code: 'llm_provider_error', message: 'Vertex image returned HTTP 401.' }],
    });
    const notices = renderNotices(ctx);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      type: 'RENDERINGS_READY',
      title: 'Some AI Concept Renderings Failed',
    });
    expect(notices[0].message).toContain('ready');
    expect(notices[0].message).toContain('a and b');
    expect(notices[0].message).toContain('rendering of c');
    expect(notices[0].message).toContain('No credits were charged');
    expect(notices[0].message).not.toContain('401');
  });

  it('sends one failure notification when no rendering works', async () => {
    const ctx = setup(50, {}, [PHOTO]);
    await finishAnalysis(ctx);
    await Promise.all(
      renderRuns(ctx).map((run) =>
        deliver(ctx, run, { status: 'failed', results: null, errors: [{ code: 'unsafe_url' }] }),
      ),
    );
    const notices = renderNotices(ctx);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ type: 'AI_RUN_FAILED' });
    expect(notices[0].message).toContain('a, b and c');
    expect(notices[0].message).toContain('photo could not be opened');
  });

  it('explains renderings that could not start because the credits ran out', async () => {
    const ctx = setup(3, {}, [PHOTO]); // the analysis itself burns all 3
    const requests = await finishAnalysis(ctx);
    expect(requests).toHaveLength(0);
    expect(renderRuns(ctx)).toHaveLength(3);
    expect(renderRuns(ctx)[0]).toMatchObject({ status: 'failed', creditsCharged: 0 });
    expect(renderNotices(ctx)).toHaveLength(1);
    expect(renderNotices(ctx)[0].message).toContain('not enough credits');
  });

  it("does not charge the owner for renderings of an admin's re-run", async () => {
    const ctx = setup(50, {}, [PHOTO]);
    ctx.aiClient.post.mockImplementation(async (_p: string, body: any) => ({
      request_id: body.request_id,
      job_id: 'job-1',
      status: 'accepted',
    }));
    const adminId = new Types.ObjectId();
    const { data } = await ctx.service.run(
      user,
      'analysis_run',
      { propertyAnalysisId: String(analysisId) },
      adminId,
    );
    const { raw, ts, sig } = signed(
      envelope(String(data.runId), { results: { concepts: [{ concept_id: 'a', name: 'A' }] } }),
    );
    await ctx.service.handleCallback(raw, ts, sig);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const [render] = renderRuns(ctx);
    expect(render.startedByAdmin).toEqual(adminId);
    await deliver(ctx, render);
    expect(ctx.users.balances[String(userId)]).toBe(50);
  });

  it('fails a run whose callback never came when its owner looks at it', async () => {
    const ctx = setup(10);
    const { accepted } = await startVisualization(ctx);
    const run = await ctx.runs.findById(accepted.data.runId);
    const read = () => ctx.service.getRun(user, String(run._id));
    expect((await read()).data.status).toBe('running');
    run.createdAt = new Date(Date.now() - 31 * 60 * 1000);
    expect((await read()).data.status).toBe('failed');
    expect(run.aiErrors[0].code).toBe('timed_out');
    expect(run.creditsCharged).toBeNull();
  });

  it('lets the AI service deliver again when storing the result failed', async () => {
    const ctx = setup(10);
    const { requestId } = await startVisualization(ctx);
    const run = await ctx.runs.findById(requestId);
    const save = run.save;
    run.save = async () => {
      throw new Error('database down');
    };
    await expect(deliver(ctx, run)).rejects.toThrow('database down');
    run.save = save;
    run.status = 'running';
    await deliver(ctx, run);
    expect(run.status).toBe('completed');
    expect(run.creditsCharged).toBe(3);
  });

  const statuses = (ctx: ReturnType<typeof setup>) =>
    ctx.analyses.updateOne.mock.calls.map(([, update]: any[]) => update.$set.status);

  it('marks the property in progress, then completed', async () => {
    const ctx = setup(50);
    await finishAnalysis(ctx);
    expect(statuses(ctx)).toEqual(['in_progress', 'completed']);
  });

  it('puts the property back to draft when its only analysis fails', async () => {
    const ctx = setup(50);
    ctx.aiClient.post.mockImplementation(async (_p: string, body: any) => ({
      request_id: body.request_id,
      job_id: 'job-1',
      status: 'accepted',
    }));
    await ctx.service.run(user, 'analysis_run', { propertyAnalysisId: String(analysisId) });
    const requestId = (ctx.aiClient.post.mock.calls[0] as any[])[1].request_id;
    const { raw, ts, sig } = signed(
      envelope(requestId, { status: 'failed', results: null, usage: [], total_tokens: 0 }),
    );
    await ctx.service.handleCallback(raw, ts, sig);
    expect(statuses(ctx)).toEqual(['in_progress', 'draft']);
    expect(ctx.users.balances[String(userId)]).toBe(50);
  });

  it('puts the property back to draft when the AI service refuses the job', async () => {
    const ctx = setup(50);
    ctx.aiClient.post.mockRejectedValue(new HttpException('AI service: down', 503));
    await expect(
      ctx.service.run(user, 'analysis_run', { propertyAnalysisId: String(analysisId) }),
    ).rejects.toMatchObject({ status: 503 });
    expect(statuses(ctx)).toEqual(['in_progress', 'draft']);
  });

  it('does not render without a main photo', async () => {
    expect(await finishAnalysis(setup(50))).toHaveLength(0);
  });

  it('warns once when the balance drops below ten credits', async () => {
    const ctx = setup(11);
    await finishAnalysis(ctx); // burns 3: 11 -> 8
    const low = ctx.notifications.create.mock.calls.filter(([n]) => n.type === 'LOW_CREDIT');
    expect(low).toHaveLength(1);
    expect(ctx.notifications.emailUser).toHaveBeenCalledWith(
      userId,
      'lowCredit',
      expect.any(String),
      expect.any(Array),
    );
  });

  it('caps the burn at the remaining balance', async () => {
    const ctx = setup(2);
    const { requestId } = await startVisualization(ctx);
    const { raw, ts, sig } = signed(
      envelope(requestId, { results: {}, total_tokens: 9000 }),
    );
    await ctx.service.handleCallback(raw, ts, sig);
    expect(ctx.users.balances[String(userId)]).toBe(0);
    expect(ctx.usage.rows[0]).toMatchObject({
      creditsBurned: 9,
      creditsDeducted: 2,
    });
  });
});
