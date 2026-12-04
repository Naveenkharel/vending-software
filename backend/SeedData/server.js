import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import axios from 'axios';
import { v4 as uuidv4 } from 'uuid';
import admin from 'firebase-admin';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
try { require('dotenv').config(); } catch {}

// ── Firebase init ─────────────────────────────────────────────
let serviceAccount;
if (process.env.FIREBASE_SERVICE_ACCOUNT) {
  try {
    serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    console.log(' Firebase: env var');
  } catch (e) {
    console.error(' Bad FIREBASE_SERVICE_ACCOUNT:', e.message);
    process.exit(1);
  }
} else {
  try {
    serviceAccount = require('./serviceAccountKey.json');
    console.log(' Firebase: file');
  } catch {
    console.error(' No Firebase credentials found');
    process.exit(1);
  }
}

admin.initializeApp({
  credential:  admin.credential.cert(serviceAccount),
  databaseURL: process.env.FIREBASE_RTDB_URL,
});

const db   = admin.firestore();
const rtdb = admin.database();

// ── RTDB → Firestore mirror ───────────────────────────────────
// WHY THIS EXISTS:
// The vending machine runs an Arduino Mega 2560 + ESP8266 (AT firmware).
// That AT firmware can open TLS to Firebase RTDB, but it CANNOT open TLS
// to this Render host — CIPSTART returns an instant ERROR because the old
// AT SDK can't complete a modern Let's Encrypt / TLS 1.2 handshake.
// So the machine can never successfully call POST /api/dispense/ack.
//
// It CAN write to RTDB reliably. So instead of relying on the machine to
// reach us, we watch RTDB from here and mirror any status change into
// Firestore — which is what the website actually polls via
// GET /api/dispense/status/:orderId.
//
// The /api/dispense/ack endpoint below is kept for backwards compatibility
// (and works fine from any client that CAN reach us), but is no longer
// required for the website to update.
const VALID_STATUSES = ['queued', 'dispensing', 'dispensed', 'failed'];

const mirrorStatusToFirestore = async (orderId, status) => {
  if (!orderId || !VALID_STATUSES.includes(status)) return;

  const ts = admin.firestore.FieldValue.serverTimestamp();

  // dispense_queue — the collection the website polls
  const dispRef  = db.collection('dispense_queue').doc(orderId);
  const dispSnap = await dispRef.get();

  if (dispSnap.exists) {
    if (dispSnap.data().status === status) return;   // already in sync, skip
    await dispRef.update({ status, updatedAt: ts });
  } else {
    await dispRef.set({ orderId, status, createdAt: ts, updatedAt: ts }, { merge: true });
  }

  // orders — keep the master record in step too
  const orderRef  = db.collection('orders').doc(orderId);
  const orderSnap = await orderRef.get();
  if (orderSnap.exists) {
    await orderRef.update({ status, updatedAt: ts });
  }

  console.log(` RTDB → Firestore mirror: ${orderId} → ${status}`);
};

const startRtdbMirror = () => {
  if (!process.env.FIREBASE_RTDB_URL) {
    console.warn('  RTDB mirror NOT started (FIREBASE_RTDB_URL not set)');
    return;
  }

  const ref = rtdb.ref('dispense_queue');

  const handler = (snap) => {
    const val = snap.val();
    mirrorStatusToFirestore(snap.key, val && val.status)
      .catch(e => console.error('Mirror error:', e.message));
  };

  // child_added fires for existing entries on startup too, so anything that
  // changed while the server was asleep/restarting gets caught up.
  ref.on('child_added',   handler);
  ref.on('child_changed', handler);

  console.log('RTDB mirror listening on dispense_queue');
};

startRtdbMirror();

const app = express();

const allowedOrigins = [
  process.env.FRONTEND_URL,
  'http://localhost:5173',
  'http://localhost:3000',
].filter(Boolean);

app.use(cors({
  origin: (origin, cb) => {
    if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
    cb(new Error(`CORS blocked: ${origin}`));
  }
}));
app.use(express.json());

// ── eSewa config ──────────────────────────────────────────────
const ESEWA_CONFIG = {
  productCode: process.env.ESEWA_PRODUCT_CODE ,
  secretKey:   process.env.ESEWA_SECRET_KEY   ,
  paymentUrl:  process.env.ESEWA_PAYMENT_URL,
  verifyUrls: [
    process.env.ESEWA_STATUS_URL
  ],
};
if (
  !ESEWA_CONFIG.productCode ||
  !ESEWA_CONFIG.secretKey ||
  !ESEWA_CONFIG.paymentUrl ||
  !ESEWA_CONFIG.verifyUrls[0]
) {
  throw new Error("Missing eSewa production configuration");
}
// ── Signature ─────────────────────────────────────────────────
const generateEsewaSignature = (totalAmount, transactionUuid) => {
  const amount  = String(parseFloat(totalAmount));
  const message = `total_amount=${amount},transaction_uuid=${transactionUuid},product_code=${ESEWA_CONFIG.productCode}`;
  const signature = crypto
    .createHmac('sha256', ESEWA_CONFIG.secretKey)
    .update(message)
    .digest('base64');
  console.log('Signing:', message);
  return { signature, signedFieldNames: 'total_amount,transaction_uuid,product_code', amount };
};

// ── Verify eSewa callback signature ───────────────────────────
const verifyEsewaSignature = (responseData) => {
  const { signed_field_names, signature: receivedSig } = responseData;
  const fields   = signed_field_names.split(',');
  const msgStr   = fields.map(f => `${f}=${responseData[f]}`).join(',');
  const expected = crypto
    .createHmac('sha256', ESEWA_CONFIG.secretKey)
    .update(msgStr)
    .digest('base64');
  console.log(' Verify message:', msgStr);
  console.log('   Match:', expected === receivedSig);
  return { valid: expected === receivedSig };
};

// ── Try eSewa status API (best effort) ────────────────────────
const tryEsewaStatusCheck = async (uuid, amount) => {
  const params = `product_code=${ESEWA_CONFIG.productCode}&transaction_uuid=${uuid}&total_amount=${amount}`;
  for (const url of ESEWA_CONFIG.verifyUrls) {
    try {
      const resp = await axios.get(`${url}?${params}`, { timeout: 6000 });
      console.log(' eSewa status:', resp.data);
      return { reached: true, data: resp.data };
    } catch (err) {
      console.warn(` ${url} unreachable: ${err.message}`);
    }
  }
  return { reached: false, data: null };
};

// ── Complete order helper ─────────────────────────────────────
const completeOrder = async (orderId, order, esewaRef = '') => {
  const batch = db.batch();
  const orderRef = db.collection('orders').doc(orderId);

  batch.update(orderRef, {
    status:     'paid',
    esewaRef,
    verifiedAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt:  admin.firestore.FieldValue.serverTimestamp(),
  });

  for (const item of order.items) {
    const invRef  = db.collection('inventory').doc(item.id);
    const invSnap = await invRef.get();
    if (invSnap.exists) {
      const newQty = Math.max(0, (parseInt(invSnap.data().quantity) || 0) - item.quantity);
      batch.update(invRef, { quantity: newQty, updatedAt: new Date().toISOString() });
    }
  }

  await batch.commit();

  // Write dispense job to Firestore
  const dispenseJob = {
    orderId,
    status:      'queued',
    items:       order.items.map(i => ({ slot: i.slot, name: i.name, quantity: i.quantity })),
    totalAmount: order.totalAmount,
    createdAt:   admin.firestore.FieldValue.serverTimestamp(),
    updatedAt:   admin.firestore.FieldValue.serverTimestamp(),
  };
  await db.collection('dispense_queue').doc(orderId).set(dispenseJob);

  // Also write to RTDB for ESP32
  if (process.env.FIREBASE_RTDB_URL) {
    await rtdb.ref(`dispense_queue/${orderId}`).set({
      ...dispenseJob,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  }

  console.log(` Order completed and queued for dispense: ${orderId}`);
};

// ── POST /api/esewa/initiate ──────────────────────────────────
app.post('/api/esewa/initiate', async (req, res) => {
  try {
    const { amount, items } = req.body;

    if (!amount || parseFloat(amount) <= 0)
      return res.status(400).json({ success: false, message: 'Invalid amount' });
    if (!items?.length)
      return res.status(400).json({ success: false, message: 'No items' });

    const transactionUuid = uuidv4();
    const { signature, signedFieldNames, amount: normalizedAmount } =
      generateEsewaSignature(amount, transactionUuid);

    await db.collection('orders').doc(transactionUuid).set({
      transactionUuid,
      status:        'pending',
      items:         items.map(i => ({
        id:       i.id,
        slot:     i.slot,
        name:     i.name,
        price:    parseFloat(i.price),
        quantity: parseInt(i.quantity),
      })),
      totalAmount:   parseFloat(normalizedAmount),
      paymentMethod: 'esewa',
      createdAt:     admin.firestore.FieldValue.serverTimestamp(),
      updatedAt:     admin.firestore.FieldValue.serverTimestamp(),
    });

    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
    const paymentData = {
      amount:                  normalizedAmount,
      tax_amount:              '0',
      total_amount:            normalizedAmount,
      transaction_uuid:        transactionUuid,
      product_code:            ESEWA_CONFIG.productCode,
      product_service_charge:  '0',
      product_delivery_charge: '0',
      success_url:             `${frontendUrl}/payment/success`,
      failure_url:             `${frontendUrl}/payment/failure`,
      signed_field_names:      signedFieldNames,
      signature,
    };

    console.log(`Initiated: ${transactionUuid} Rs.${normalizedAmount}`);
    res.json({ success: true, paymentData, paymentUrl: ESEWA_CONFIG.paymentUrl, orderId: transactionUuid });

  } catch (err) {
    console.error('Initiate error:', err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ── POST /api/esewa/verify ────────────────────────────────────
app.post('/api/esewa/verify', async (req, res) => {
  try {
    const { encodedResponse, orderId } = req.body;
    if (!encodedResponse || !orderId)
      return res.status(400).json({ success: false, message: 'Missing data' });

    const orderRef  = db.collection('orders').doc(orderId);
    const orderSnap = await orderRef.get();
    if (!orderSnap.exists)
      return res.status(404).json({ success: false, message: 'Order not found' });

    const order = orderSnap.data();

    if (['paid', 'dispensing', 'dispensed'].includes(order.status))
      return res.json({ success: true, message: 'Already verified' });
    if (order.status === 'failed')
      return res.status(400).json({ success: false, message: 'Order failed' });

    let responseData;
    try {
      responseData = JSON.parse(Buffer.from(encodedResponse, 'base64').toString('utf-8'));
    } catch {
      return res.status(400).json({ success: false, message: 'Cannot decode response' });
    }

    console.log(' eSewa callback:', JSON.stringify(responseData));

    const { transaction_uuid, total_amount } = responseData;

    if (transaction_uuid !== orderId)
      return res.status(400).json({ success: false, message: 'UUID mismatch' });

    const { valid } = verifyEsewaSignature(responseData);
    if (!valid) {
      await orderRef.update({ status: 'failed', failReason: 'Signature mismatch', updatedAt: admin.firestore.FieldValue.serverTimestamp() });
      return res.status(400).json({ success: false, message: 'Invalid signature' });
    }

    if (Math.abs(parseFloat(total_amount) - order.totalAmount) > 0.5) {
      await orderRef.update({ status: 'failed', failReason: 'Amount mismatch', updatedAt: admin.firestore.FieldValue.serverTimestamp() });
      return res.status(400).json({ success: false, message: 'Amount mismatch' });
    }

    const { reached, data: esewaData } = await tryEsewaStatusCheck(transaction_uuid, total_amount);

    if (reached && esewaData.status !== 'COMPLETE') {
      await orderRef.update({ status: 'failed', failReason: `eSewa: ${esewaData.status}`, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
      return res.status(400).json({ success: false, message: `Payment status: ${esewaData.status}` });
    }

    if (!reached) {
      console.warn('eSewa status API unreachable — trusting signature');
      if (process.env.REQUIRE_STATUS_CHECK === 'true') {
        return res.status(503).json({ success: false, message: 'Cannot verify with eSewa — try again' });
      }
    }

    await completeOrder(orderId, order, esewaData?.refId || '');

    res.json({ success: true, message: 'Payment verified', orderId, transactionId: transaction_uuid });

  } catch (err) {
    console.error('Verify error:', err.response?.data || err.message);
    res.status(500).json({ success: false, message: 'Verification error', error: err.message });
  }
});

// ── GET /api/dispense/status/:orderId ─────────────────────────
// FIX: falls back to orders collection if dispense_queue missing
app.get('/api/dispense/status/:orderId', async (req, res) => {
  try {
    const { orderId } = req.params;

    const dispSnap = await db.collection('dispense_queue').doc(orderId).get();
    if (dispSnap.exists) {
      const d = dispSnap.data();
      console.log(`Status: ${orderId} → ${d.status}`);
      return res.json({ success: true, status: d.status, items: d.items || [] });
    }

    // Fallback to orders collection
    const orderSnap = await db.collection('orders').doc(orderId).get();
    if (orderSnap.exists) {
      const o = orderSnap.data();
      console.log(`Status (orders fallback): ${orderId} → ${o.status}`);
      return res.json({ success: true, status: o.status, items: o.items || [] });
    }

    return res.status(404).json({ success: false, message: 'Order not found' });

  } catch (e) {
    console.error('Status poll error:', e.message);
    res.status(500).json({ success: false, message: e.message });
  }
});

// ── GET /api/dispense/next (ESP32 HTTP fallback) ──────────────
app.get('/api/dispense/next', async (req, res) => {
  try {
    const snapshot = await db.collection('dispense_queue')
      .where('status', '==', 'queued')
      .orderBy('createdAt', 'asc')
      .limit(1)
      .get();

    if (snapshot.empty) return res.json({ success: true, job: null });

    const docRef = snapshot.docs[0].ref;
    const job    = snapshot.docs[0].data();
    const ts     = admin.firestore.FieldValue.serverTimestamp();

    await docRef.update({ status: 'dispensing', updatedAt: ts });
    await db.collection('orders').doc(job.orderId).update({ status: 'dispensing', updatedAt: ts });
    if (process.env.FIREBASE_RTDB_URL)
      await rtdb.ref(`dispense_queue/${job.orderId}/status`).set('dispensing');

    res.json({ success: true, job: { orderId: job.orderId, items: job.items } });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ── POST /api/dispense/ack ────────────────────────────────────
// FIX: better logging + creates doc if missing + updates all collections
app.post('/api/dispense/ack', async (req, res) => {
  try {
    const { orderId, status } = req.body;

    console.log(`🤖 ESP32 ACK received: orderId=${orderId} status=${status}`);

    if (!orderId || !['dispensed', 'failed'].includes(status)) {
      console.error('❌ Invalid ACK payload:', req.body);
      return res.status(400).json({ success: false, message: 'Invalid payload' });
    }

    const ts = admin.firestore.FieldValue.serverTimestamp();

    // Update dispense_queue
    const dispRef  = db.collection('dispense_queue').doc(orderId);
    const dispSnap = await dispRef.get();
    if (dispSnap.exists) {
      await dispRef.update({ status, updatedAt: ts });
      console.log(` Firestore dispense_queue/${orderId} → ${status}`);
    } else {
      await dispRef.set({ orderId, status, updatedAt: ts, createdAt: ts });
      console.warn(` dispense_queue doc missing — created: ${orderId}`);
    }

    // Update orders
    const orderRef  = db.collection('orders').doc(orderId);
    const orderSnap = await orderRef.get();
    if (orderSnap.exists) {
      await orderRef.update({ status, updatedAt: ts });
      console.log(`Firestore orders/${orderId} → ${status}`);
    } else {
      console.warn(` orders/${orderId} not found`);
    }

    // Update RTDB
    if (process.env.FIREBASE_RTDB_URL) {
      await rtdb.ref(`dispense_queue/${orderId}/status`).set(status);
      console.log(` RTDB dispense_queue/${orderId}/status → ${status}`);
    }

    res.json({ success: true, message: `Order ${orderId} marked ${status}` });

  } catch (e) {
    console.error('ACK error:', e.message);
    res.status(500).json({ success: false, message: e.message });
  }
});

// ── GET /api/health ───────────────────────────────────────────
app.get('/api/health', (_req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.json({
    status: 'ok',
    mode:   ESEWA_CONFIG.productCode === 'EPAYTEST' ? 'TEST' : 'LIVE',
    rtdb:   !!process.env.FIREBASE_RTDB_URL,
    cors:   allowedOrigins,
  });
});
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`\n Server: http://localhost:${PORT}`);
  console.log(`   eSewa  : ${ESEWA_CONFIG.productCode}`);
  console.log(`   RTDB   : ${process.env.FIREBASE_RTDB_URL || '⚠️  not set'}`);
  console.log(`   CORS   : ${allowedOrigins.join(', ')}\n`);
});