import { HttpException } from '@nestjs/common';
import { Types } from 'mongoose';
import { AdminDashboardService } from './admin-dashboard.service';

const ID = new Types.ObjectId().toString();
const FIT = {
  concept_id: 'cafe',
  overall_score: 74.5,
  subscores: { competition: 58 },
  normalized_weights: { competition: 0.2 },
  strengths: ['Good income'],
  weaknesses: [],
  risks: ['High rent'],
};

function build(runs: any[], exists = true) {
  const query: any = { sort: () => query, select: () => query, lean: async () => runs };
  const aiRunModel = { find: jest.fn(() => query), updateMany: jest.fn(async () => ({})) };
  const analysisModel = { exists: jest.fn(async () => (exists ? { _id: ID } : null)) };
  return new AdminDashboardService(
    {} as any,
    {} as any,
    {} as any,
    analysisModel as any,
    aiRunModel as any,
    {} as any,
  );
}

describe('AdminDashboardService re-run', () => {
  const admin: any = { _id: 'admin', role: 'admin' };
  const owner: any = { _id: 'owner', role: 'tenant' };

  function buildRerun(active: boolean, user: any) {
    const query: any = { select: () => query, lean: async () => ({ user: user?._id ?? null }) };
    const ai = { run: jest.fn(async () => ({ data: {} })) };
    const service = new AdminDashboardService(
      { findById: async () => user } as any,
      {} as any,
      {} as any,
      { exists: async () => ({ _id: ID }), findById: () => query } as any,
      { exists: async () => (active ? { _id: 'r' } : null), updateMany: async () => ({}) } as any,
      ai as any,
    );
    return { service, ai };
  }

  it('runs as the owner, or as the admin when the project has none', async () => {
    for (const [user, expected] of [[owner, owner], [null, admin]]) {
      const { service, ai } = buildRerun(false, user);
      await service.rerunAnalysis(ID, admin);
      expect(ai.run).toHaveBeenCalledWith(expected, 'analysis_run', { propertyAnalysisId: ID }, 'admin');
    }
  });

  it('refuses while an analysis is still running', async () => {
    const { service, ai } = buildRerun(true, owner);
    await expect(service.rerunAnalysis(ID, admin)).rejects.toMatchObject({ status: 409 });
    expect(ai.run).not.toHaveBeenCalled();
  });
});

describe('AdminDashboardService project results', () => {
  it('numbers versions from the oldest run and returns the newest first', async () => {
    const { data } = await build([
      { _id: 'a', module: 'concepts', status: 'completed', creditsCharged: 3, results: [{ concept_id: 'gym', name: 'Gym', score: 61 }] },
      { _id: 'b', module: 'analysis_run', status: 'completed', creditsCharged: 8, results: { concepts: [{ concept_id: 'cafe', name: 'Cafe' }], fit_score: FIT, cost: { low_usd: 1, high_usd: 2 } } },
      { _id: 'c', module: 'analysis_run', status: 'failed', results: null },
    ]).getAnalysisVersions(ID);
    expect(data.map((v) => [v.runId, v.version])).toEqual([['c', 3], ['b', 2], ['a', 1]]);
    expect(data[0]).toMatchObject({ concepts: [], creditsCharged: null, cost: null });
    expect(data[1].concepts[0].fitScore).toBe(75);
    expect(data[1].cost).toEqual({ lowUsd: 1, highUsd: 2 });
  });

  it('reads the narrative from a report run or a full analysis run', async () => {
    const full = await build([{ _id: 'b', module: 'analysis_run', results: { market: {}, report: { executive_summary: 'Strong site', risks: 'Rent' } } }]).getAnalysisReport(ID);
    expect(full.data).toMatchObject({ executiveSummary: 'Strong site', risks: 'Rent', market: null });
    const single = await build([{ _id: 'r', module: 'report', results: { executive_summary: 'Solo' } }]).getAnalysisReport(ID);
    expect(single.data?.executiveSummary).toBe('Solo');
    expect((await build([]).getAnalysisReport(ID)).data).toBeNull();
  });

  it('adds the fit breakdown to each concept', async () => {
    const { data } = await build([{ _id: 'b', module: 'analysis_run', results: { concepts: [{ concept_id: 'cafe' }], fit_score: FIT } }]).getAnalysisRenderings(ID);
    expect(data.concepts[0].fit).toMatchObject({ subscores: [{ key: 'competition', score: 58, weight: 0.2 }], risks: ['High rent'] });
  });

  it('says what became of each rendering and which photo a picture came from', async () => {
    const visualize = (id: string, concept: string, extra: any) => ({
      _id: id,
      module: 'visualize',
      createdAt: new Date(),
      request: { concept_id: concept, images: [{ url: 'one.jpg' }, { url: 'two.jpg' }] },
      ...extra,
    });
    const { data } = await build([
      visualize('r3', 'cafe', {
        status: 'failed',
        aiErrors: [{ code: 'llm_provider_error', message: 'HTTP 401' }],
      }),
      visualize('r2', 'gym', {
        status: 'completed',
        results: { image_urls: ['render.png'], image_sources: [1] },
      }),
      visualize('r1', 'salon', { status: 'running', createdAt: new Date(Date.now() - 3600_000) }),
      {
        _id: 'b',
        module: 'analysis_run',
        status: 'completed',
        results: {
          concepts: ['cafe', 'gym', 'salon', 'bank'].map((concept_id) => ({ concept_id })),
        },
      },
    ]).getAnalysisRenderings(ID);
    const [cafe, gym, salon, bank] = data.concepts as any[];
    expect(cafe.rendering).toMatchObject({ status: 'failed', runId: 'r3' });
    expect(cafe.rendering.reason).not.toContain('401');
    expect(gym.rendering).toMatchObject({ status: 'completed', reason: null });
    expect(gym.visualizations[0].images[0].sourceUrl).toBe('two.jpg');
    expect(salon.rendering.status).toBe('failed');
    expect(bank.rendering).toBeNull();
  });

  it('shows the provider error to admins only', async () => {
    const message = 'The Google image quota is used up or 0. Check the plan and billing.';
    const service = build([
      {
        _id: 'r',
        module: 'visualize',
        status: 'failed',
        createdAt: new Date(),
        request: { concept_id: 'cafe' },
        aiErrors: [{ code: 'image_quota_exhausted', message }],
      },
      {
        _id: 'b',
        module: 'analysis_run',
        status: 'completed',
        results: { concepts: [{ concept_id: 'cafe' }] },
      },
    ]);
    const rendering = async (forAdmin?: boolean) =>
      ((await service.getAnalysisRenderings(ID, forAdmin)).data.concepts as any[])[0].rendering;
    expect((await rendering(true)).detail).toBe(message);
    const owner = await rendering();
    expect(owner.reason).toContain('limit has been reached');
    expect(JSON.stringify(owner)).not.toMatch(/quota|billing/i);
  });

  it('reads the cost of every recommended concept', async () => {
    const { data } = await build([
      {
        _id: 'b',
        module: 'analysis_run',
        results: {
          concepts: [
            { concept_id: 'cafe', cost: { concept_id: 'cafe', low_usd: 1 } },
            { concept_id: 'gym', cost: { concept_id: 'gym', low_usd: 5 } },
          ],
          cost: { concept_id: 'cafe', low_usd: 1, drivers: ['Written'] },
        },
      },
    ]).getAnalysisRenderings(ID);
    expect(data.concepts.map((c: any) => c.cost.lowUsd)).toEqual([1, 5]);
    expect((data.concepts[0] as any).cost.drivers).toEqual(['Written']);
  });

  it('marks runs with no result after the stale window as failed, leaving credits open', async () => {
    const service = build([]);
    const aiRunModel = (service as any).aiRunModel;
    await service.getAnalysisVersions(ID);
    const [filter, update] = aiRunModel.updateMany.mock.calls[0];
    expect(filter.status).toEqual({ $in: ['pending', 'running'] });
    expect(filter.createdAt.$lt.getTime()).toBeLessThanOrEqual(Date.now() - 30 * 60 * 1000);
    expect(update.$set.status).toBe('failed');
    expect(update.$set).not.toHaveProperty('creditsCharged');
    expect(update.$push.aiErrors.code).toBe('timed_out');
  });

  it('reads competitor rings keyed like "0.5_miles" from the AI market result', async () => {
    const { data } = await build([
      {
        _id: 'r1',
        module: 'analysis_run',
        results: { market: { competitor_counts_by_radius: { '3_miles': 9, '0.5_miles': 2, '1_miles': 4 } } },
      },
    ]).getAnalysisMarket(ID);
    expect(data!.competitorCountsByRadius).toEqual([
      { miles: 0.5, count: 2 },
      { miles: 1, count: 4 },
      { miles: 3, count: 9 },
    ]);
  });

  it('rejects unknown projects', async () => {
    await expect(build([]).getAnalysisVersions('nope')).rejects.toBeInstanceOf(HttpException);
    await expect(build([], false).getAnalysisReport(ID)).rejects.toBeInstanceOf(HttpException);
  });
});
