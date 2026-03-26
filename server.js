// ─────────────────────────────────────────────
//  StockSense — Stripe Subscription Backend
//  Node.js + Express
// ─────────────────────────────────────────────

require("dotenv").config();
const express = require("express");
const cors = require("cors");
const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);

const app = express();

// ── Stripe webhook needs raw body, everything else gets JSON ──
app.use("/webhook", express.raw({ type: "application/json" }));
app.use(express.json());
app.use(cors({ origin: process.env.FRONTEND_URL || "*" }));

// ─────────────────────────────────────────────
//  PLAN → STRIPE PRICE ID MAP
//  Replace these with your real Price IDs from
//  the Stripe dashboard after creating products.
// ─────────────────────────────────────────────
const PRICE_IDS = {
  Starter:        { monthly: "price_STARTER_MONTHLY_ID",  annual: "price_STARTER_ANNUAL_ID"  },
  Growth:         { monthly: "price_GROWTH_MONTHLY_ID",   annual: "price_GROWTH_ANNUAL_ID"   },
  Pro:            { monthly: "price_PRO_MONTHLY_ID",      annual: "price_PRO_ANNUAL_ID"      },
};

// ─────────────────────────────────────────────
//  POST /create-subscription
//  Called by the frontend after Stripe.js
//  creates a PaymentMethod. Creates a Customer,
//  attaches the card, and starts a subscription
//  with a 14-day free trial.
// ─────────────────────────────────────────────
app.post("/create-subscription", async (req, res) => {
  const { paymentMethodId, email, name, businessName, plan, billing } = req.body;

  if (!paymentMethodId || !email || !plan) {
    return res.status(400).json({ error: "Missing required fields." });
  }

  const priceId = PRICE_IDS[plan]?.[billing === "annual" ? "annual" : "monthly"];
  if (!priceId) {
    return res.status(400).json({ error: `Unknown plan: ${plan}` });
  }

  try {
    // 1. Create a Stripe Customer
    const customer = await stripe.customers.create({
      email,
      name,
      payment_method: paymentMethodId,
      invoice_settings: { default_payment_method: paymentMethodId },
      metadata: { businessName: businessName || "", plan },
    });

    // 2. Create the Subscription with a 14-day trial
    const subscription = await stripe.subscriptions.create({
      customer: customer.id,
      items: [{ price: priceId }],
      trial_period_days: 14,
      payment_settings: {
        payment_method_types: ["card"],
        save_default_payment_method: "on_subscription",
      },
      expand: ["latest_invoice.payment_intent"],
      metadata: { businessName: businessName || "", plan },
    });

    // 3. Return subscription details to the frontend
    res.json({
      subscriptionId: subscription.id,
      customerId:     customer.id,
      status:         subscription.status,        // "trialing"
      trialEnd:       subscription.trial_end,     // unix timestamp
      clientSecret:   subscription.latest_invoice?.payment_intent?.client_secret ?? null,
    });

  } catch (err) {
    console.error("Stripe error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────
//  POST /cancel-subscription
//  Cancels at period end (customer keeps access
//  until the billing period is up).
// ─────────────────────────────────────────────
app.post("/cancel-subscription", async (req, res) => {
  const { subscriptionId } = req.body;
  if (!subscriptionId) return res.status(400).json({ error: "Missing subscriptionId." });

  try {
    const subscription = await stripe.subscriptions.update(subscriptionId, {
      cancel_at_period_end: true,
    });
    res.json({ status: subscription.status, cancelAtPeriodEnd: subscription.cancel_at_period_end });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────
//  POST /webhook
//  Stripe sends events here. Use this to
//  provision access, send emails, etc.
//  Your webhook secret is in .env
// ─────────────────────────────────────────────
app.post("/webhook", (req, res) => {
  const sig = req.headers["stripe-signature"];
  let event;

  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    console.error("Webhook signature failed:", err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  switch (event.type) {

    case "customer.subscription.trial_will_end": {
      // Fires 3 days before trial ends — send a reminder email
      const sub = event.data.object;
      console.log(`⚠️  Trial ending soon for customer: ${sub.customer}`);
      // TODO: trigger your email service (e.g. SendGrid, Resend, Postmark)
      break;
    }

    case "customer.subscription.created": {
      // Trial started — provision access, create DB record, send welcome email
      const sub = event.data.object;
      console.log(`✅ New subscription: ${sub.id} | Plan: ${sub.metadata.plan} | Status: ${sub.status}`);
      // TODO: create user account in your database
      break;
    }

    case "invoice.payment_succeeded": {
      // Trial converted or renewal paid — make sure access is active
      const invoice = event.data.object;
      console.log(`💳 Payment succeeded: ${invoice.id} | Customer: ${invoice.customer}`);
      // TODO: mark subscription as active in your DB
      break;
    }

    case "invoice.payment_failed": {
      // Payment failed — alert the customer, pause access if needed
      const invoice = event.data.object;
      console.log(`❌ Payment failed: ${invoice.id} | Customer: ${invoice.customer}`);
      // TODO: send payment failure email, update DB status
      break;
    }

    case "customer.subscription.deleted": {
      // Subscription cancelled and fully ended — revoke access
      const sub = event.data.object;
      console.log(`🚫 Subscription cancelled: ${sub.id}`);
      // TODO: disable account in your DB
      break;
    }

    default:
      console.log(`Unhandled event type: ${event.type}`);
  }

  res.json({ received: true });
});

// ─────────────────────────────────────────────
//  Health check
// ─────────────────────────────────────────────
app.get("/health", (req, res) => res.json({ status: "ok", time: new Date().toISOString() }));

// ─────────────────────────────────────────────
//  Start server
// ─────────────────────────────────────────────
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`StockSense backend running on port ${PORT}`));
