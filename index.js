const express = require("express");
const admin = require("firebase-admin");
const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const STRIPE_TEST_SECRET_KEY = defineSecret("STRIPE_TEST_SECRET_KEY");
const STRIPE_LIVE_SECRET_KEY = defineSecret("STRIPE_LIVE_SECRET_KEY");
const STRIPE_TEST_WEBHOOK_SECRET = defineSecret("STRIPE_TEST_WEBHOOK_SECRET");
const STRIPE_LIVE_WEBHOOK_SECRET = defineSecret("STRIPE_LIVE_WEBHOOK_SECRET");

const IS_PRODUCTION = false;

const app = express();

if (!admin.apps.length) {
  admin.initializeApp();
}
app.use(express.json());


function mapPlan(productId) {
  switch (productId) {
    case "CirloPremiumSubscriptionMonthly":
      return {
        planName: "CirloPremiumSubscriptionMonthly",
        tenure: "Monthly",
        price: 0,
      };
    case "CirloPremiumSubscriptionYearly":
      return {
        planName: "CirloPremiumSubscriptionYearly",
        tenure: "Yearly",
        price: 0,
      };
    default:
      return {
        planName: productId || "",
        tenure: "",
        price: 0,
      };
  }
}

function getSubscriptionState(eventType) {
  const activeEvents = [
    "INITIAL_PURCHASE",
    "RENEWAL",
    "UNCANCELLATION",
    "NON_RENEWING_PURCHASE",
    "PRODUCT_CHANGE",
  ];

  const inactiveEvents = [
    "CANCELLATION",
    "EXPIRATION",
    "BILLING_ISSUE",
  ];

  if (activeEvents.includes(eventType)) return true;
  if (inactiveEvents.includes(eventType)) return false;
  return null;
}

app.post("/revenuecat", async (req, res) => {
  try {
    if (!req.body || !req.body.event) {
      console.error("Invalid RevenueCat payload:", req.body);
      return res.status(400).send("Invalid payload");
    }

    const rc = req.body.event;
    const eventType = rc.type;

    console.log("RevenueCat event:", eventType);

    if (eventType === "TRANSFER") {
      console.warn("TRANSFER event ignored", {
        transferred_from: rc.transferred_from || [],
        transferred_to: rc.transferred_to || [],
      });
      return res.status(200).send("TRANSFER ignored");
    }

    const userId = rc.app_user_id;
    if (!userId) {
      console.warn("Ignored event without app_user_id:", eventType, rc);
      return res.status(200).send("Ignored event without app_user_id");
    }

    const productId = rc.product_id || "";
    const purchasedAtMs = rc.purchased_at_ms || rc.event_timestamp_ms || Date.now();
    const expirationMs = rc.expiration_at_ms || null;

    const startDate = new Date(purchasedAtMs);
    const expirationDate = expirationMs ? new Date(expirationMs) : null;

    const subscriptionState = getSubscriptionState(eventType);
    const isSubscribed = subscriptionState === null ? true : subscriptionState;

    const { planName, tenure, price } = mapPlan(productId);

    const db = admin.firestore();
    const userRef = db.collection("User").doc(userId);

    // If cancellation event, mark subscription as canceled in Firestore
    if (eventType === "CANCELLATION" || eventType === "EXPIRATION") {
      console.log("Handling subscription cancellation for user:", userId);
    }

    await userRef.set(
      {
        subscribed: isSubscribed,
        SubscriptionID: productId,
        ExpirationTime: expirationDate,
        Platform: "ios",
        RevenueCatEventType: eventType,
        updated_time: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    const existingSubSnap = await db
      .collection("Subscription")
      .where("SubscribedUser", "==", userRef)
      .limit(1)
      .get();

    const subscriptionData = {
      SubscribedUser: userRef,
      PlanName: planName,
      StartTime: startDate,
      EndTime: expirationDate,
      ID: productId,
      Status: isSubscribed ? "true" : "false",
      InvoiceID: "",
      InvoiceFile: "",
      CardBrand: "",
      CardDigits: "",
      Price: price,
      Tenure: tenure,
    };

    if (!isSubscribed) {
      subscriptionData.CancelledAt = admin.firestore.FieldValue.serverTimestamp();
    }

    if (existingSubSnap.empty) {
      subscriptionData.created_time = admin.firestore.FieldValue.serverTimestamp();
      await db.collection("Subscription").add(subscriptionData);
      console.log(`Created Subscription doc for user ${userId}`);
    } else {
      const subDocRef = existingSubSnap.docs[0].ref;
      await subDocRef.set(subscriptionData, { merge: true });
      console.log(`Updated Subscription doc for user ${userId}`);
    }

    return res.status(200).send("OK");
  } catch (error) {
    console.error("Error processing RevenueCat event:", error);
    return res.status(500).send("Internal Server Error");
  }
});

exports.revenuecatWebhook = onRequest(app);
// =========================================



function getStripeConfig() {
  const stripeSecretKey = IS_PRODUCTION
    ? STRIPE_LIVE_SECRET_KEY.value()
    : STRIPE_TEST_SECRET_KEY.value();

  const endpointSecret = IS_PRODUCTION
    ? STRIPE_LIVE_WEBHOOK_SECRET.value()
    : STRIPE_TEST_WEBHOOK_SECRET.value();

  const stripe = require("stripe")(stripeSecretKey);

  return { stripe, endpointSecret };
}

// Helper function to handle timestamps
function toDateOrNull(unixTime) {
  if (!unixTime) return null;
  return admin.firestore.Timestamp.fromMillis(unixTime * 1000);
}

// Helper function to convert values to numbers or null
function toNumberOrNull(value) {
  if (value === null || value === undefined) return null;
  return Number(value);
}

// The rest of your function follows

////////////////////////////////////////
//=====CHECKOUT SESSION=======================

// Toggle for the Stripe Price IDs
const priceMap = IS_PRODUCTION
  ? {
      monthly: 'price_1SaBHXDyupvajtSsc9F8sRZk',
      yearly: 'price_1SaBHlDyupvajtSsADzOnNV2',
    }
  : {
      monthly: 'price_1SaBEERiaiM1p8bpErw9Zfd7',
      yearly: 'price_1SaBF0RiaiM1p8bp0miMKoGg',
    };

async function sendPosthogEvent(eventName, properties = {}) {
  try {
    await fetch("https://us.i.posthog.com/capture/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_key: "phc_3mn4ahrigtcNGnfWMhGQm8idzYQzDukx4wO6LNlWd8H", // your PostHog API key
        event: eventName,
        properties,
        distinct_id: properties.user_id || "cloud_function",
      }),
    });
  } catch (err) {
    console.error("PostHog failed:", err);
  }
}

// Create Checkout Session (for FlutterFlow)


// ==================================================================
exports.createCheckoutSession = onCall(
  {
    secrets: [STRIPE_TEST_SECRET_KEY, STRIPE_LIVE_SECRET_KEY],
  },
  async (request) => {
    try {
      const { stripe } = getStripeConfig();

      const { interval, plan } = request.data || {};
      const user_id = request.auth?.uid;

      if (!interval || !user_id) {
        throw new Error(
          `Missing required parameters. interval=${interval}, user_id=${user_id}`
        );
      }

      const priceId = priceMap[interval];
      if (!priceId) {
        throw new Error(`Invalid interval: ${interval}`);
      }

      const session = await stripe.checkout.sessions.create({
        mode: "subscription",
        line_items: [{ price: priceId, quantity: 1 }],
        success_url: "https://cirlo.flutterflow.app/Success",
        cancel_url: "https://cirlo.flutterflow.app/Cancel",
        metadata: {
          firebase_uid: user_id,
          plan: plan || "Premium",
          interval,
        },
      });

      console.log(
        `✅ Created ${interval} checkout session for user ${user_id}: ${session.url}`
      );

      return { url: session.url };
    } catch (error) {
      console.error("🔥 Error creating Checkout Session:", error);
      throw new HttpsError("internal", error.message);
    }
  });
// ==================================================================





// Stripe Webhook to listen to subscription-related events

// 🔹 helper functions (TOP of file)
// 🔹 helper functions (TOP of file)

function getPlanName(item) {
  const priceId = item?.price?.id || '';

  switch (priceId) {
    case 'price_1SaBEERiaiM1p8bpErw9Zfd7': // monthly
      return 'Premium Plan';
    case 'price_1SaBF0RiaiM1p8bp0miMKoGg': // yearly
      return 'Premium Plan';
    default:
      return 'Premium Plan';
  }
}

function getTenure(item) {
  const interval = item?.price?.recurring?.interval || '';
  if (interval === 'year') return 'Yearly';
  if (interval === 'month') return 'Monthly';
  return '';
}

function getPeriodEnd(subscriptionObj) {
  return (
    subscriptionObj?.current_period_end ||
    subscriptionObj?.items?.data?.[0]?.current_period_end ||
    null
  );
}

function getPeriodStart(subscriptionObj) {
  return (
    subscriptionObj?.current_period_start ||
    subscriptionObj?.items?.data?.[0]?.current_period_start ||
    subscriptionObj?.created ||
    null
  );
}

// 🔹 webhook function

exports.stripeWebhookV1 = onRequest(
  {
    secrets: [
      STRIPE_TEST_SECRET_KEY,
      STRIPE_LIVE_SECRET_KEY,
      STRIPE_TEST_WEBHOOK_SECRET,
      STRIPE_LIVE_WEBHOOK_SECRET,
    ],
  },
  async (req, res) => {
    if (req.method !== "POST") {
      return res.status(405).send("Method Not Allowed");
    }

    const { stripe, endpointSecret } = getStripeConfig();
    const db = admin.firestore();
    const sig = req.headers["stripe-signature"];
    let event;

    try {
      event = stripe.webhooks.constructEvent(req.rawBody, sig, endpointSecret);
    } catch (err) {
      console.error("⚠️ Webhook signature verification failed.", err.message);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

  async function findUserByCustomerId(customerId) {
    if (!customerId) return null;

    const snap = await db
      .collection('User')
      .where('stripe_customerID', '==', customerId)
      .limit(1)
      .get();

    if (snap.empty) return null;
    return snap.docs[0];
  }

  async function findOrCreateSubscriptionDoc(userRef) {
    const snap = await db
      .collection('Subscription')
      .where('SubscribedUser', '==', userRef)
      .limit(1)
      .get();

    if (!snap.empty) return snap.docs[0].ref;
    return db.collection('Subscription').doc();
  }

  async function getExpandedInvoice(invoiceId, subscriptionObj = null) {
    try {
      const invoiceFull = await stripe.invoices.retrieve(invoiceId, {
        expand: [
          'payment_intent.payment_method',
          'payment_intent.latest_charge.payment_method_details',
        ],
      });

      let cardBrand = '';
      let cardLast4 = '';

      const pi = invoiceFull.payment_intent;
      if (pi) {
        const paymentMethod =
          pi.payment_method?.card ||
          pi.latest_charge?.payment_method_details?.card ||
          null;

        cardBrand = paymentMethod?.brand || '';
        cardLast4 = paymentMethod?.last4 || '';
      }

      if ((!cardBrand || !cardLast4) && subscriptionObj?.default_payment_method) {
        const pm = await stripe.paymentMethods.retrieve(
          subscriptionObj.default_payment_method
        );
        cardBrand = pm.card?.brand || '';
        cardLast4 = pm.card?.last4 || '';
      }

      return {
        hosted_invoice_url: invoiceFull.hosted_invoice_url || '',
        invoice_pdf: invoiceFull.invoice_pdf || '',
        amount_paid: Number(invoiceFull.amount_paid || 0),
        amount_due: Number(invoiceFull.amount_due || 0),
        currency: invoiceFull.currency || '',
        created: toDateOrNull(invoiceFull.created),
        paid_at: toDateOrNull(invoiceFull.status_transitions?.paid_at),
        status: invoiceFull.status || '',
        CardBrand: cardBrand,
        CardDigits: cardLast4,
      };
    } catch (err) {
      console.warn(`⚠️ Could not expand invoice ${invoiceId}:`, err.message);
      return {
        hosted_invoice_url: '',
        invoice_pdf: '',
        amount_paid: 0,
        amount_due: 0,
        currency: '',
        created: null,
        paid_at: null,
        status: '',
        CardBrand: '',
        CardDigits: '',
      };
    }
  }

  try {
    console.log('📩 Stripe event received:', event.type);

    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object;
        let userDoc = null;

        const uid = session.metadata?.firebase_uid || null;
        if (uid) {
          const directUser = await db.collection('User').doc(uid).get();
          if (directUser.exists) userDoc = directUser;
        }

        if (!userDoc) {
          userDoc = await findUserByCustomerId(session.customer);
        }

        if (!userDoc) {
          console.error(`❌ Could not resolve user for session ${session.id}`);
          break;
        }

        const userRef = userDoc.ref;

        const subscriptionId = session.subscription;
        if (!subscriptionId) {
          console.warn(`⚠️ Missing subscriptionId in session ${session.id}`);
          break;
        }

        const subscription = await stripe.subscriptions.retrieve(subscriptionId);
        const item = subscription.items?.data?.[0] || null;

        const latestInvoiceId =
          typeof subscription.latest_invoice === 'string'
            ? subscription.latest_invoice
            : subscription.latest_invoice?.id || '';

        const subRef = await findOrCreateSubscriptionDoc(userRef);

        await subRef.set(
          {
            SubscribedUser: userRef,
            created_time: admin.firestore.FieldValue.serverTimestamp(),
            PlanName: getPlanName(item),
            StartTime: toDateOrNull(getPeriodStart(subscription)),
            EndTime: toDateOrNull(getPeriodEnd(subscription)),
            ID: item?.price?.id || '',
            Status: subscription.status || '',
            CancelledAt: toDateOrNull(subscription.canceled_at),
            Price: toNumberOrNull(item?.price?.unit_amount) || 0,
            Tenure: getTenure(item),
            stripe_subscription_id: subscription.id || '',
            stripe_customer_id: subscription.customer || '',
          },
          { merge: true }
        );

        await userRef.set(
          {
            subscribed: true,
            SubscriptionID: subRef,
            ExpirationTime: toDateOrNull(getPeriodEnd(subscription)),
            Platform: 'android',
            stripe_customerID: subscription.customer || '',
            updated_time: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        if (latestInvoiceId) {
          const invoiceInfo = await getExpandedInvoice(latestInvoiceId, subscription);

          await db.collection('Invoices').doc(latestInvoiceId).set(
            {
              SubscribedUser: userRef,
              SubscriptionID: subRef,
              invoice_id: latestInvoiceId,
              stripe_subscription_id: subscription.id || '',
              status: invoiceInfo.status,
              hosted_invoice_url: invoiceInfo.hosted_invoice_url,
              invoice_pdf: invoiceInfo.invoice_pdf,
              amount_paid: invoiceInfo.amount_paid,
              amount_due: invoiceInfo.amount_due,
              currency: invoiceInfo.currency,
              created: invoiceInfo.created,
              paid_at: invoiceInfo.paid_at,
              CardBrand: invoiceInfo.CardBrand,
              CardDigits: invoiceInfo.CardDigits,
            },
            { merge: true }
          );

          console.log(`✅ Invoice doc created from checkout session: ${latestInvoiceId}`);
        }

        console.log(`✅ checkout.session.completed handled for user ${userDoc.id}`);
        break;
      }

      case 'invoice.payment_succeeded':
      case 'invoice.paid': {
        const invoice = event.data.object;
        console.log('💰 Handling invoice event:', event.type, invoice.id);

        const customerId = invoice.customer;
        const userDoc = await findUserByCustomerId(customerId);

        if (!userDoc) {
          console.warn(`⚠️ No user found for customer ${customerId}`);
          break;
        }

        const userRef = userDoc.ref;

        const subscriptionId =
          typeof invoice.subscription === 'string'
            ? invoice.subscription
            : invoice.subscription?.id || '';

        let subscriptionObj = null;
        let item = null;

        if (subscriptionId) {
          subscriptionObj = await stripe.subscriptions.retrieve(subscriptionId);
          item = subscriptionObj.items?.data?.[0] || null;
        }

        const subRef = await findOrCreateSubscriptionDoc(userRef);
        console.log('📄 Subscription ref found:', subRef.path);

        const invoiceInfo = await getExpandedInvoice(invoice.id, subscriptionObj);
        console.log('🧾 Expanded invoice info:', invoiceInfo);

        await userRef.set(
          {
            subscribed: true,
            SubscriptionID: subRef,
            ExpirationTime: toDateOrNull(getPeriodEnd(subscriptionObj)),
            Platform: 'android',
            stripe_customerID: customerId || '',
            updated_time: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        await subRef.set(
          {
            SubscribedUser: userRef,
            PlanName: getPlanName(item),
            StartTime: toDateOrNull(getPeriodStart(subscriptionObj)) || invoiceInfo.created,
            EndTime: toDateOrNull(getPeriodEnd(subscriptionObj)),
            ID: item?.price?.id || '',
            Status: subscriptionObj?.status || 'active',
            CancelledAt: toDateOrNull(subscriptionObj?.canceled_at),
            Price: toNumberOrNull(item?.price?.unit_amount) || 0,
            Tenure: getTenure(item),
            stripe_subscription_id: subscriptionId || '',
            stripe_customer_id: customerId || '',
          },
          { merge: true }
        );

        await db.collection('Invoices').doc(invoice.id).set(
          {
            SubscribedUser: userRef,
            SubscriptionID: subRef,
            invoice_id: invoice.id,
            stripe_subscription_id: subscriptionId || '',
            status: invoiceInfo.status || invoice.status || '',
            hosted_invoice_url: invoiceInfo.hosted_invoice_url,
            invoice_pdf: invoiceInfo.invoice_pdf,
            amount_paid: invoiceInfo.amount_paid,
            amount_due: invoiceInfo.amount_due,
            currency: invoiceInfo.currency,
            created: invoiceInfo.created,
            paid_at: invoiceInfo.paid_at,
            CardBrand: invoiceInfo.CardBrand,
            CardDigits: invoiceInfo.CardDigits,
          },
          { merge: true }
        );

        console.log(`✅ Invoice doc created/updated: ${invoice.id}`);
        break;
      }

      case 'invoice.payment_failed': {
        const invoice = event.data.object;
        const customerId = invoice.customer;
        const userDoc = await findUserByCustomerId(customerId);

        if (!userDoc) {
          console.warn(`⚠️ No user found for customer ${customerId}`);
          break;
        }

        const userRef = userDoc.ref;

        const subscriptionId =
          typeof invoice.subscription === 'string'
            ? invoice.subscription
            : invoice.subscription?.id || '';

        let subscriptionObj = null;
        let item = null;

        if (subscriptionId) {
          subscriptionObj = await stripe.subscriptions.retrieve(subscriptionId);
          item = subscriptionObj.items?.data?.[0] || null;
        }

        const subRef = await findOrCreateSubscriptionDoc(userRef);
        const invoiceInfo = await getExpandedInvoice(invoice.id, subscriptionObj);

        await subRef.set(
          {
            SubscribedUser: userRef,
            PlanName: getPlanName(item),
            StartTime: toDateOrNull(getPeriodStart(subscriptionObj)),
            EndTime: toDateOrNull(getPeriodEnd(subscriptionObj)),
            ID: item?.price?.id || '',
            Status: 'failed',
            CancelledAt: toDateOrNull(subscriptionObj?.canceled_at),
            Price: toNumberOrNull(item?.price?.unit_amount) || 0,
            Tenure: getTenure(item),
            stripe_subscription_id: subscriptionId || '',
            stripe_customer_id: customerId || '',
          },
          { merge: true }
        );

        await userRef.set(
          {
            subscribed: false,
            SubscriptionID: subRef,
            ExpirationTime: toDateOrNull(getPeriodEnd(subscriptionObj)),
            Platform: 'android',
            stripe_customerID: customerId || '',
            updated_time: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        await db.collection('Invoices').doc(invoice.id).set(
          {
            SubscribedUser: userRef,
            SubscriptionID: subRef,
            invoice_id: invoice.id,
            stripe_subscription_id: subscriptionId || '',
            status: invoiceInfo.status || invoice.status || 'failed',
            hosted_invoice_url: invoiceInfo.hosted_invoice_url,
            invoice_pdf: invoiceInfo.invoice_pdf,
            amount_paid: invoiceInfo.amount_paid,
            amount_due: invoiceInfo.amount_due,
            currency: invoiceInfo.currency,
            created: invoiceInfo.created,
            paid_at: invoiceInfo.paid_at,
            CardBrand: invoiceInfo.CardBrand,
            CardDigits: invoiceInfo.CardDigits,
          },
          { merge: true }
        );

        console.log(`❌ invoice.payment_failed handled: ${invoice.id}`);
        break;
      }

      case 'customer.subscription.updated': {
        const subscription = event.data.object;
        const customerId = subscription.customer;
        const userDoc = await findUserByCustomerId(customerId);

        if (!userDoc) {
          console.warn(`⚠️ No user found for customer ${customerId}`);
          break;
        }

        const userRef = userDoc.ref;
        const item = subscription.items?.data?.[0] || null;
        const isActive = ['trialing', 'active'].includes(subscription.status);
        const subRef = await findOrCreateSubscriptionDoc(userRef);

        await subRef.set(
          {
            SubscribedUser: userRef,
            PlanName: getPlanName(item),
            StartTime: toDateOrNull(getPeriodStart(subscription)),
            EndTime: toDateOrNull(getPeriodEnd(subscription)),
            ID: item?.price?.id || '',
            Status: subscription.status || '',
            CancelledAt: toDateOrNull(subscription.canceled_at),
            Price: toNumberOrNull(item?.price?.unit_amount) || 0,
            Tenure: getTenure(item),
            stripe_subscription_id: subscription.id || '',
            stripe_customer_id: customerId || '',
          },
          { merge: true }
        );

        await userRef.set(
          {
            subscribed: isActive,
            SubscriptionID: subRef,
            ExpirationTime: toDateOrNull(getPeriodEnd(subscription)),
            Platform: 'android',
            stripe_customerID: customerId || '',
            updated_time: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        console.log(`🔄 customer.subscription.updated handled: ${subscription.id}`);
        break;
      }

      case 'customer.subscription.deleted': {
        const subscription = event.data.object;
        const customerId = subscription.customer;
        const userDoc = await findUserByCustomerId(customerId);

        if (!userDoc) {
          console.warn(`⚠️ No user found for customer ${customerId}`);
          break;
        }

        const userRef = userDoc.ref;
        const item = subscription.items?.data?.[0] || null;
        const subRef = await findOrCreateSubscriptionDoc(userRef);

        await subRef.set(
          {
            SubscribedUser: userRef,
            PlanName: getPlanName(item),
            StartTime: toDateOrNull(getPeriodStart(subscription)),
            EndTime: toDateOrNull(getPeriodEnd(subscription)),
            ID: item?.price?.id || '',
            Status: 'canceled',
            CancelledAt:
              toDateOrNull(subscription.canceled_at) ||
              admin.firestore.FieldValue.serverTimestamp(),
            Price: toNumberOrNull(item?.price?.unit_amount) || 0,
            Tenure: getTenure(item),
            stripe_subscription_id: subscription.id || '',
            stripe_customer_id: customerId || '',
          },
          { merge: true }
        );

        await userRef.set(
          {
            subscribed: false,
            SubscriptionID: subRef,
            ExpirationTime: toDateOrNull(getPeriodEnd(subscription)),
            Platform: 'android',
            stripe_customerID: customerId || '',
            updated_time: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        console.log(`🗑️ customer.subscription.deleted handled: ${subscription.id}`);
        break;
      }

      default: {
        console.log(`⚡ Unhandled event type: ${event.type}`);
        break;
      }
    }

    return res.status(200).send('Event received');
  } catch (error) {
    console.error('❌ Error handling Stripe webhook:', error);
    return res.status(500).send('Webhook handler failed');
  }
});