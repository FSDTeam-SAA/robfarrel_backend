import Stripe from 'stripe';
import { CreditPurchaseService } from './credit-purchase.service';

const SECRET = 'whsec_test';

function setup() {
  const transaction = { _id: 't1', amountPaid: 30 };
  const transactionModel = {
    // The second delivery of the same event finds nothing left to claim.
    findOneAndUpdate: jest.fn().mockResolvedValueOnce(transaction).mockResolvedValue(null),
    updateOne: jest.fn().mockResolvedValue({}),
  };
  const userModel = {
    findByIdAndUpdate: jest.fn(() => ({ select: async () => ({ creditBalance: 181 }) })),
    findById: jest.fn(() => ({ select: async () => ({ name: 'Buyer' }) })),
  };
  const notifications = { create: jest.fn(), emailUser: jest.fn(), notifyAdmins: jest.fn() };
  const config = {
    get: (key: string) => ({ 'stripe.secretKey': 'sk_test_x', 'stripe.webhookSecret': SECRET })[key],
  };
  const service = new CreditPurchaseService(
    userModel as any,
    transactionModel as any,
    config as any,
    {} as any,
    notifications as any,
  );
  return { service, userModel, transactionModel };
}

const payload = JSON.stringify({
  id: 'evt_1',
  object: 'event',
  type: 'checkout.session.completed',
  data: { object: { id: 'cs_1', payment_intent: 'pi_1', metadata: { userId: 'u1', creditVolume: '175' } } },
});
const sign = (secret: string) =>
  new Stripe('sk_test_x').webhooks.generateTestHeaderString({ payload, secret });

describe('CreditPurchaseService webhook', () => {
  it('adds the credits of the plan once, also when Stripe repeats the event', async () => {
    const { service, userModel, transactionModel } = setup();
    await service.handleWebhook(Buffer.from(payload), sign(SECRET));
    await service.handleWebhook(Buffer.from(payload), sign(SECRET));

    expect(userModel.findByIdAndUpdate).toHaveBeenCalledTimes(1);
    expect(userModel.findByIdAndUpdate).toHaveBeenCalledWith(
      'u1',
      { $inc: { creditBalance: 175 } },
      { new: true },
    );
    expect(transactionModel.updateOne).toHaveBeenCalledWith({ _id: 't1' }, { $set: { balanceAfter: 181 } });
  });

  it('adds nothing when the signature is wrong', async () => {
    const { service, userModel } = setup();
    await expect(service.handleWebhook(Buffer.from(payload), sign('whsec_other'))).rejects.toThrow('Webhook Error');
    expect(userModel.findByIdAndUpdate).not.toHaveBeenCalled();
  });
});
