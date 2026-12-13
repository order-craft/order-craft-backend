const logger = require("../logger");
const Bill = require("../models/Bill");
const {
  BILLING_PLANS,
  DEFAULT_COMMISSION_RATE,
  applyDueSubscriptionCharges,
} = require("../Helpers/billing");

// Validates plan fields from a request body. Returns { error } or { values }.
const readPlanInput = (body = {}) => {
  const { billingPlan, commissionRate, subscriptionFee, planStartedAt } = body;
  const values = {};
  if (billingPlan !== undefined) {
    if (!BILLING_PLANS.includes(billingPlan)) {
      return {
        error: `billingPlan must be one of: ${BILLING_PLANS.join(", ")}`,
      };
    }
    values.billingPlan = billingPlan;
  }
  if (commissionRate !== undefined) {
    const rate = Number(commissionRate);
    if (!Number.isFinite(rate) || rate < 0 || rate > 1) {
      return { error: "commissionRate must be between 0 and 1 (0.04 = 4%)" };
    }
    values.commissionRate = rate;
  }
  if (subscriptionFee !== undefined) {
    const fee = Number(subscriptionFee);
    if (!Number.isFinite(fee) || fee < 0) {
      return { error: "subscriptionFee must be a positive number" };
    }
    values.subscriptionFee = fee;
  }
  if (planStartedAt !== undefined) {
    const start = new Date(planStartedAt);
    if (Number.isNaN(start.getTime())) {
      return { error: "planStartedAt must be a valid date" };
    }
    values.planStartedAt = start;
  }
  const plan = values.billingPlan;
  if (
    (plan === "monthly" || plan === "yearly") &&
    !(values.subscriptionFee > 0)
  ) {
    return {
      error: "A monthly or yearly plan needs a subscriptionFee above 0",
    };
  }
  return { values };
};

// Applies validated plan values to a bill. A subscription plan starts now
// (or at planStartedAt) and its first period is charged right away.
const applyPlan = (bill, values) => {
  const previousPlan = bill.billingPlan || "commission";
  Object.assign(bill, values);
  const plan = bill.billingPlan || "commission";
  if (plan === "commission") {
    bill.nextDueDate = null;
    return;
  }
  if (plan !== previousPlan || values.planStartedAt) {
    bill.planStartedAt = values.planStartedAt || new Date();
    bill.nextDueDate = bill.planStartedAt;
  }
};

// The plan summary the dashboard shows.
const planSummary = (bill) => {
  const plan = bill.billingPlan || "commission";
  const summary = { type: plan };
  if (plan === "commission") {
    summary.commissionRate =
      typeof bill.commissionRate === "number"
        ? bill.commissionRate
        : DEFAULT_COMMISSION_RATE;
  } else {
    summary.fee = bill.subscriptionFee;
    summary.startedAt = bill.planStartedAt;
    summary.nextChargeAt = bill.nextDueDate;
    if (bill.nextDueDate) {
      const start = new Date(bill.nextDueDate);
      if (plan === "yearly") start.setFullYear(start.getFullYear() - 1);
      else start.setMonth(start.getMonth() - 1);
      summary.currentPeriodStart = start;
    } else {
      summary.currentPeriodStart = null;
    }
  }
  return summary;
};

// Create a new bill
const createBill = async (req, res) => {
  try {
    const { client, totalAmount } = req.body;
    const { error: planError, values: planValues } = readPlanInput(req.body);
    if (planError) {
      return res.status(400).json({ message: planError });
    }

    const existingBill = await Bill.findOne({ client });
    if (existingBill) {
      return res
        .status(400)
        .json({ message: "Bill for this client already exists." });
    }

    const bill = new Bill({ client, totalAmount });
    applyPlan(bill, planValues);
    applyDueSubscriptionCharges(bill);
    await bill.save();

    res.status(201).json({ message: "Bill created successfully.", bill });
  } catch (error) {
    res
      .status(500)
      .json({ message: "Error creating bill.", error: error.message });
  }
};

// Get all bills
const getAllBills = async (req, res) => {
  try {
    const bills = await Bill.find().populate("client", "fullName email");
    res.status(200).json(bills);
  } catch (error) {
    res
      .status(500)
      .json({ message: "Error fetching bills.", error: error.message });
  }
};

// Get a single bill by client ID
const getBillByClient = async (req, res) => {
  try {
    const clientId = req.superClientId;
    const bill = await Bill.findOne({ client: clientId }).populate(
      "client",
      "name email",
    );
    if (!bill) {
      return res
        .status(404)
        .json({ message: "Bill not found for this client." });
    }

    if (applyDueSubscriptionCharges(bill)) {
      await bill.save();
    }

    res.status(200).json({ ...bill.toObject(), plan: planSummary(bill) });
  } catch (error) {
    res
      .status(500)
      .json({ message: "Error fetching bill.", error: error.message });
  }
};

// Update a bill (e.g., adding a payment)
const updateBill = async (req, res) => {
  try {
    const { clientId } = req.params;
    const { amountPaid, description } = req.body;

    const bill = await Bill.findOne({ client: clientId });
    if (!bill) {
      return res
        .status(404)
        .json({ message: "Bill not found for this client." });
    }

    // Update payment and log transaction
    bill.amountPaid += amountPaid;
    bill.transactions.push({
      amount: amountPaid,
      description,
      type: "payment",
    });
    await bill.save();

    res.status(200).json({ message: "Bill updated successfully.", bill });
  } catch (error) {
    res
      .status(500)
      .json({ message: "Error updating bill.", error: error.message });
  }
};

// Change a venue owner's billing plan (internal / admin only).
// Body: { billingPlan, commissionRate?, subscriptionFee?, planStartedAt? }
const updateBillingPlan = async (req, res) => {
  try {
    const { clientId } = req.params;
    const { error, values } = readPlanInput(req.body);
    if (error) {
      return res.status(400).json({ message: error });
    }
    if (!values.billingPlan) {
      return res.status(400).json({ message: "billingPlan is required" });
    }

    const bill = await Bill.findOne({ client: clientId });
    if (!bill) {
      return res
        .status(404)
        .json({ message: "Bill not found for this client." });
    }

    applyPlan(bill, values);
    applyDueSubscriptionCharges(bill);
    await bill.save();

    res.status(200).json({
      message: "Billing plan updated.",
      bill: { ...bill.toObject(), plan: planSummary(bill) },
    });
  } catch (error) {
    res
      .status(500)
      .json({ message: "Error updating billing plan.", error: error.message });
  }
};

// Delete a bill
const deleteBill = async (req, res) => {
  try {
    const { clientId } = req.params;

    const bill = await Bill.findOneAndDelete({ client: clientId });
    if (!bill) {
      return res
        .status(404)
        .json({ message: "Bill not found for this client." });
    }

    res.status(200).json({ message: "Bill deleted successfully." });
  } catch (error) {
    res
      .status(500)
      .json({ message: "Error deleting bill.", error: error.message });
  }
};

// Get transaction details by client ID
const getTransactionsByClient = async (req, res) => {
  try {
    const { clientId } = req.params;
    const superClientId = req.superClientId;

    if (String(clientId) !== String(superClientId)) {
      logger.warn(
        `[BILL] Blocked access to bill ${clientId} from superClient ${superClientId}`,
      );
      return res
        .status(404)
        .json({ message: "Bill not found for this client." });
    }

    const bill = await Bill.findOne({ client: clientId }).populate(
      "client",
      "name email",
    );
    if (!bill) {
      return res
        .status(404)
        .json({ message: "Bill not found for this client." });
    }

    res.status(200).json({ transactions: bill.transactions });
  } catch (error) {
    res
      .status(500)
      .json({ message: "Error fetching transactions.", error: error.message });
  }
};

// Get total revenue (dashboard utility)
const getTotalRevenue = async (req, res) => {
  try {
    const bills = await Bill.find();
    const totalRevenue = bills.reduce((sum, bill) => sum + bill.amountPaid, 0);

    res.status(200).json({ totalRevenue });
  } catch (error) {
    res.status(500).json({
      message: "Error calculating total revenue.",
      error: error.message,
    });
  }
};

// Get outstanding balance (dashboard utility)
const getOutstandingBalance = async (req, res) => {
  try {
    const bills = await Bill.find();
    const totalOutstanding = bills.reduce((sum, bill) => sum + bill.balance, 0);

    res.status(200).json({ totalOutstanding });
  } catch (error) {
    res.status(500).json({
      message: "Error calculating outstanding balance.",
      error: error.message,
    });
  }
};

module.exports = {
  createBill,
  getAllBills,
  getBillByClient,
  updateBill,
  updateBillingPlan,
  deleteBill,
  getTransactionsByClient,
  getTotalRevenue,
  getOutstandingBalance,
};
