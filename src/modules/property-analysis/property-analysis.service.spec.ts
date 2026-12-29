import { Types } from 'mongoose';
import { PropertyAnalysisService, PropertyViewer } from './property-analysis.service';

const owner = new Types.ObjectId();
const stranger = new Types.ObjectId();
const id = new Types.ObjectId();

const viewer = (userId: Types.ObjectId | null, extra: Partial<PropertyViewer> = {}) => ({
  userId: userId ? String(userId) : null,
  isAdmin: false,
  isService: false,
  ...extra,
});

/** Chainable query stub that resolves to `value` and records the filter it was built with. */
function query(value: any) {
  const chain: any = { populate: jest.fn(() => chain), lean: async () => value };
  for (const name of ['sort', 'skip', 'limit', 'select']) chain[name] = () => chain;
  return chain;
}

function setup() {
  const record = { _id: id, user: owner, assets: [{ _id: 'a1', publicId: 'p/1' }] };
  const visible = (filter: any) =>
    String(filter._id) === String(id) && (!filter.user || String(filter.user) === String(owner));
  const model: any = {
    create: jest.fn(async (data: any) => ({ toObject: () => ({ ...data, shareToken: null }) })),
    find: jest.fn((_filter: any) => query([])),
    countDocuments: jest.fn(async () => 0),
    findOne: jest.fn((filter: any) => query(visible(filter) ? record : null)),
    findOneAndUpdate: jest.fn((filter: any, _p: any) => query(visible(filter) ? record : null)),
    findOneAndDelete: jest.fn(async (filter: any) => (visible(filter) ? record : null)),
    exists: jest.fn(async (filter: any) => visible(filter)),
  };
  const admin: any = { getAnalysisMarket: jest.fn(async () => ({ data: null })) };
  const cloudinary: any = { delete: jest.fn(async () => undefined) };
  const service = new PropertyAnalysisService(model, {} as any, admin, cloudinary);
  return { service, model, admin, cloudinary };
}

describe('PropertyAnalysisService access', () => {
  it('lets the owner and an admin in, and answers 404 to anyone else', async () => {
    const { service, cloudinary } = setup();
    const other = viewer(stranger);
    await expect(service.findById(other, String(id))).rejects.toMatchObject({ status: 404 });
    await expect(service.update(other, String(id), {})).rejects.toMatchObject({ status: 404 });
    await expect(service.delete(other, String(id))).rejects.toMatchObject({ status: 404 });
    await expect(service.market(other, String(id))).rejects.toMatchObject({ status: 404 });
    expect(cloudinary.delete).not.toHaveBeenCalled();

    await expect(service.findById(viewer(owner), String(id))).resolves.toBeDefined();
    await expect(
      service.findById(viewer(stranger, { isAdmin: true }), String(id)),
    ).resolves.toBeDefined();
    await service.delete(viewer(owner), String(id));
    expect(cloudinary.delete).toHaveBeenCalledWith('p/1');
  });

  it("ignores another user's id in a list request", async () => {
    const { service, model } = setup();
    await service.findAll(viewer(owner), { userId: String(stranger) });
    expect(String(model.find.mock.calls[0][0].user)).toBe(String(owner));
    await expect(service.findByUserId(viewer(owner), String(stranger))).rejects.toMatchObject({
      status: 403,
    });
    await service.findAll(viewer(null, { isAdmin: true }), {});
    expect(model.find.mock.calls[1][0].user).toBeUndefined();
  });

  it('takes the owner from the token, not from the body', async () => {
    const { service, model } = setup();
    const created = await service.create(viewer(owner), { user: String(stranger) });
    expect(String(model.create.mock.calls[0][0].user)).toBe(String(owner));
    expect(created.data).not.toHaveProperty('shareToken');
    await service.update(viewer(owner), String(id), { user: String(stranger), status: 'draft' });
    expect(model.findOneAndUpdate.mock.calls[0][1]).toEqual({ status: 'draft' });
  });

  it('searches for the literal text', async () => {
    const { service, model } = setup();
    await service.findAll(viewer(owner), { search: '.*(' });
    expect(model.find.mock.calls[0][0].$or[0]['property.address'].$regex).toBe('\\.\\*\\(');
  });

  it('rejects malformed share tokens without a database lookup', async () => {
    const { service, model } = setup();
    await expect(service.sharedReport('abc')).rejects.toMatchObject({ status: 404 });
    expect(model.findOne).not.toHaveBeenCalled();
  });

  it('keeps private notes and the reply to them out of a shared report', async () => {
    const model: any = {
      findOne: () => query({
          _id: id,
          lease_terms: { landlord_notes: 'secret', excluded_categories: ['secret'], lease_type: 'NNN' },
        }),
    };
    const runs: any = {
      findOne: () => query({ results: { report: { fit: 'ok' }, owner_notes_reply: 'secret' } }),
    };
    const admin: any = { getAnalysisRenderings: async () => ({ data: null }) };
    const service = new PropertyAnalysisService(model, runs, admin, {} as any);
    const shared = await service.sharedReport('a'.repeat(64));
    expect(JSON.stringify(shared)).not.toContain('secret');
    expect(shared.data.run?.results).toEqual({ report: { fit: 'ok' } });
  });
});
