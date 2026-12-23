require('dotenv').config();
const express = require('express');
const axios = require('axios');
const cors = require('cors');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const BASE_URL =
  process.env.MPESA_ENV === 'production'
    ? 'https://api.safaricom.co.ke'
    : 'https://sandbox.safaricom.co.ke';

// In-memory store for payment statuses & token cache
const transactions = new Map();
let cachedToken = null;
let tokenExpiresAt = 0;

// Format phone number to 2547XXXXXXXX or 2541XXXXXXXX
function normalizePhone(raw) {
  let digits = String(raw).replace(/\D/g, '');
  if (digits.startsWith('0')) digits = '254' + digits.slice(1);
  if (digits.startsWith('7') || digits.startsWith('1')) digits = '254' + digits;
  if (!/^254[17]\d{8}$/.test(digits)) {
    throw new Error('Enter a valid Kenyan phone number (e.g. 0712345678).');
  }
  return digits;
}

// Strict yyyyMMddHHmmss timestamp
function getTimestamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return (
    now.getFullYear().toString() +
    pad(now.getMonth() + 1) +
    pad(now.getDate()) +
    pad(now.getHours()) +
    pad(now.getMinutes()) +
    pad(now.getSeconds())
  );
}

// Fetch & cache OAuth token (~55 min TTL)
async function getAccessToken() {
  if (cachedToken && Date.now() < tokenExpiresAt) return cachedToken;

  const auth = Buffer.from(
    `${process.env.MPESA_CONSUMER_KEY}:${process.env.MPESA_CONSUMER_SECRET}`
  ).toString('base64');

  const { data } = await axios.get(
    `${BASE_URL}/oauth/v1/generate?grant_type=client_credentials`,
    { headers: { Authorization: `Basic ${auth}` } }
  );

  cachedToken = data.access_token;
  tokenExpiresAt = Date.now() + 3300 * 1000;
  return cachedToken;
}

// 1. Initiate STK Push
app.post('/stkpush', async (req, res) => {
  try {
    const phone = normalizePhone(req.body.phone);
    const amount = Math.round(Number(req.body.amount));
    const accountRef = (req.body.accountRef || 'Payment').toString().slice(0, 12);

    if (!Number.isFinite(amount) || amount < 1) {
      return res.status(400).json({ error: 'Amount must be at least KES 1.' });
    }

    const token = await getAccessToken();
    const timestamp = getTimestamp();
    const shortcode = process.env.MPESA_SHORTCODE;
    const password = Buffer.from(
      `${shortcode}${process.env.MPESA_PASSKEY}${timestamp}`
    ).toString('base64');

    const payload = {
      BusinessShortCode: shortcode,
      Password: password,
      Timestamp: timestamp,
      TransactionType: process.env.TRANSACTION_TYPE || 'CustomerPayBillOnline',
      Amount: amount,
      PartyA: phone,
      PartyB: shortcode,
      PhoneNumber: phone,
      CallBackURL: process.env.MPESA_CALLBACK_URL,
      AccountReference: accountRef,
      TransactionDesc: accountRef,
    };

    const { data } = await axios.post(
      `${BASE_URL}/mpesa/stkpush/v1/processrequest`,
      payload,
      { headers: { Authorization: `Bearer ${token}` } }
    );

    const checkoutId = data.CheckoutRequestID;
    transactions.set(checkoutId, {
      checkoutId,
      phone,
      amount,
      accountRef,
      status: 'PENDING',
      message: 'Waiting for customer PIN...',
      receipt: null,
      createdAt: Date.now(),
    });

    res.json({
      success: true,
      checkoutId,
      message: data.CustomerMessage || 'Prompt sent to customer phone.',
    });
  } catch (err) {
    const msg =
      err.response?.data?.errorMessage ||
      err.response?.data?.ResponseDescription ||
      err.message;
    console.error('STK Push Error:', msg);
    res.status(500).json({ error: msg });
  }
});

// 2. Receive Safaricom Callback
app.post('/callback', (req, res) => {
  // Always acknowledge immediately so Safaricom doesn't retry
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });

  const stkCallback = req.body?.Body?.stkCallback;
  if (!stkCallback) return;

  const { CheckoutRequestID, ResultCode, ResultDesc, CallbackMetadata } =
    stkCallback;

  const record = transactions.get(CheckoutRequestID) || {
    checkoutId: CheckoutRequestID,
  };

  if (ResultCode === 0) {
    const items = CallbackMetadata?.Item || [];
    const getVal = (name) => items.find((i) => i.Name === name)?.Value ?? null;
    record.status = 'PAID';
    record.message = 'Payment received';
    record.receipt = getVal('MpesaReceiptNumber');
    record.amount = getVal('Amount') ?? record.amount;
  } else {
    record.status = 'FAILED';
    record.message = ResultDesc || 'Payment cancelled or failed';
  }

  transactions.set(CheckoutRequestID, record);
  console.log('Callback received:', record);
});

// 3. Check Payment Status (local callback cache + optional Daraja Query fallback)
app.post('/query', async (req, res) => {
  const { checkoutId } = req.body;
  if (!checkoutId) return res.status(400).json({ error: 'Missing checkoutId' });

  const cached = transactions.get(checkoutId);
  if (cached && cached.status !== 'PENDING') {
    return res.json(cached);
  }

  try {
    const token = await getAccessToken();
    const timestamp = getTimestamp();
    const shortcode = process.env.MPESA_SHORTCODE;
    const password = Buffer.from(
      `${shortcode}${process.env.MPESA_PASSKEY}${timestamp}`
    ).toString('base64');

    const { data } = await axios.post(
      `${BASE_URL}/mpesa/stkpushquery/v1/query`,
      {
        BusinessShortCode: shortcode,
        Password: password,
        Timestamp: timestamp,
        CheckoutRequestID: checkoutId,
      },
      { headers: { Authorization: `Bearer ${token}` } }
    );

    if (String(data.ResultCode) === '0') {
      const updated = {
        ...cached,
        status: 'PAID',
        message: data.ResultDesc || 'Payment confirmed',
      };
      transactions.set(checkoutId, updated);
      return res.json(updated);
    }

    if (data.ResultCode !== undefined && String(data.ResultCode) !== '0') {
      const updated = {
        ...cached,
        status: 'FAILED',
        message: data.ResultDesc || 'Cancelled or timed out',
      };
      transactions.set(checkoutId, updated);
      return res.json(updated);
    }

    res.json(cached || { checkoutId, status: 'PENDING', message: 'Waiting...' });
  } catch (err) {
    // Still processing in Daraja
    res.json(cached || { checkoutId, status: 'PENDING', message: 'Waiting for PIN...' });
  }
});

app.listen(PORT, () => {
  console.log(`M-Pesa Prompter running on http://localhost:${PORT}`);
});