const Bill = require("../models/Bill");

// Billing plans a venue owner (superClient) can be on.
//   commission – pay as you go: a share (default 4%) of every paid order.
//   monthly    – a fixed fee charged once a month, no commission.
//   yearly     – a fixed fee charged once a year, no commission.
const BILLING_PLANS = ["commission", "monthly", "yearly"];
const DEFAULT_COMMISSION_RATE = 0.04;

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const addPeriod = (date, plan) => {
  const next = new Date(date);
  if (plan === "yearly") next.setFullYear(next.getFullYear() + 1);
  else next.setMonth(next.getMonth() + 1);
  return next;
};

const periodLabel = (start, plan) => {
  const opts =
    plan === "yearly"
      ? { year: "numeric" }
      : { month: "long", year: "numeric" };
  return new Date(start).toLocaleDateString("en-GB", opts);
};

// Adds the commission for one paid order to the owner's bill, but only when
// the owner is on the commission plan. Bills created before plans existed
// have no billingPlan and keep the old 4% behaviour.
const accrueOrderCommission = async (superClientId, orderTotal, session) => {
  const clientId = superClientId?._id ?? superClientId;
  if (!clientId) return null;

  const query = Bill.findOne({ client: clientId });
  if (session) query.session(session);
  const bill = await query;
  if (!bill) {
    console.warn(`No bill found for superClient ${clientId}`);
    return null;
  }

  const plan = bill.billingPlan || "commission";
  if (plan !== "commission") return bill;

  const rate =
    typeof bill.commissionRate === "number"
      ? bill.commissionRate
      : DEFAULT_COMMISSION_RATE;
  const commission = round2((Number(orderTotal) || 0) * rate);
  if (commission <= 0) return bill;

  bill.totalAmount = round2(bill.totalAmount + commission);
  await bill.save(session ? { session } : undefined);
  return bill;
};

// Charges every subscription period that has started and not been charged
// yet, then moves nextDueDate forward. Safe to call on every read: it only
// charges a period once. Returns true when the bill changed.
const applyDueSubscriptionCharges = (bill, now = new Date()) => {
  const plan = bill.billingPlan || "commission";
  if (plan === "commission" || !(bill.subscriptionFee > 0)) return false;
  if (!bill.nextDueDate) {
    bill.nextDueDate = bill.planStartedAt || now;
  }

  let changed = false;
  // Cap the catch-up so a bad date can never loop for long.
  for (let i = 0; i < 120 && bill.nextDueDate <= now; i += 1) {
    const periodStart = new Date(bill.nextDueDate);
    bill.totalAmount = round2(bill.totalAmount + bill.subscriptionFee);
    bill.transactions.push({
      date: periodStart,
      amount: -bill.subscriptionFee,
      type: "subscription",
      description: `${plan === "yearly" ? "Yearly" : "Monthly"} plan — ${periodLabel(periodStart, plan)}`,
    });
    bill.nextDueDate = addPeriod(periodStart, plan);
    changed = true;
  }
  return changed;
};

module.exports = {
  BILLING_PLANS,
  DEFAULT_COMMISSION_RATE,
  accrueOrderCommission,
  applyDueSubscriptionCharges,
  addPeriod,
};
