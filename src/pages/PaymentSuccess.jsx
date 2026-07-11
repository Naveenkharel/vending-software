// src/pages/PaymentSuccess.jsx
import React, { useEffect, useState, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { verifyEsewaPayment, getDispenseStatus } from '../services/esewaService';
import './PaymentSuccess.css';

const DISPENSE_UI = {
  queued: {
    icon:     '⏳',
    title:    'Order Queued',
    message:  'Your order is in queue. Machine is preparing...',
    color:    '#744210',
    bg:       '#fefcbf',
    canLeave: false,
  },
  dispensing: {
    icon:     '⚙️',
    title:    'Dispensing Now!',
    message:  'Please wait in front of the machine. Your items are being dispensed.',
    color:    '#2b6cb0',
    bg:       '#ebf8ff',
    canLeave: false,
  },
  dispensed: {
    icon:     '✅',
    title:    'Done! Collect Your Items',
    message:  'All items have been dispensed. Please collect them from the machine.',
    color:    '#22543d',
    bg:       '#c6f6d5',
    canLeave: true,
  },
  failed: {
    icon:     '⚠️',
    title:    'Dispense Failed',
    message:  'Machine could not dispense. Please show your Transaction ID to staff.',
    color:    '#742a2a',
    bg:       '#fed7d7',
    canLeave: true,
  },
};

const PaymentSuccess = () => {
  const [searchParams] = useSearchParams();
  const navigate       = useNavigate();

  const [stage,          setStage]          = useState('verifying');
  const [dispenseStatus, setDispenseStatus] = useState('queued');
  const [errorMessage,   setErrorMessage]   = useState('');
  const [debugInfo,      setDebugInfo]      = useState('');
  const [transactionId,  setTransactionId]  = useState('');
  const [orderItems,     setOrderItems]     = useState([]);
  const [totalAmount,    setTotalAmount]    = useState(0);
  const [pollCount,      setPollCount]      = useState(0);

  const pollRef    = useRef(null);
  const orderIdRef = useRef(null);

  // ── Poll dispense status every 3 seconds ──────────────────
  const startPolling = (orderId) => {
    orderIdRef.current = orderId;
    if (pollRef.current) clearInterval(pollRef.current);

    pollRef.current = setInterval(async () => {
      try {
        const result = await getDispenseStatus(orderId);

        if (result.success) {
          console.log('Poll result:', result.status);
          setDispenseStatus(result.status);
          setPollCount(c => c + 1);

          // Stop polling when terminal state reached
          if (result.status === 'dispensed' || result.status === 'failed') {
            clearInterval(pollRef.current);
            console.log('Polling stopped — terminal state:', result.status);
          }
        } else {
          // dispense_queue doc not found yet — still creating, keep polling
          console.log('Dispense job not found yet, retrying...');
        }
      } catch (e) {
        console.error('Poll error:', e);
      }
    }, 3000);
  };

  useEffect(() => {
    const verify = async () => {
      const encodedData = searchParams.get('data');

      if (!encodedData) {
        setStage('failed');
        setErrorMessage('No payment data received from eSewa.');
        return;
      }

      // ── FIX 1: Get orderId from encoded data directly ──────
      // sessionStorage is unreliable after eSewa redirect
      // (browser may clear it on cross-origin navigation)
      // So we ALWAYS decode the eSewa response to get transaction_uuid
      let decodedData = {};
      try {
        decodedData = JSON.parse(atob(encodedData));
      } catch {
        setStage('failed');
        setErrorMessage('Could not decode payment response.');
        return;
      }

      // transaction_uuid IS the orderId — same value we generated
      const orderId = decodedData.transaction_uuid;

      if (!orderId) {
        setStage('failed');
        setErrorMessage('No transaction ID in payment response.');
        return;
      }

      console.log('OrderId from eSewa response:', orderId);

      // Try to get extra display info from sessionStorage (optional)
      let pending = {};
      try {
        pending = JSON.parse(sessionStorage.getItem('pendingOrder') || '{}');
      } catch {}

      try {
        const result = await verifyEsewaPayment(encodedData, orderId);

        if (result.success) {
          setTransactionId(orderId);
          setOrderItems(pending.items      || []);
          setTotalAmount(pending.totalAmount || decodedData.total_amount || 0);
          sessionStorage.removeItem('pendingOrder');
          setStage('success');
          startPolling(orderId);
        } else {
          setStage('failed');
          setErrorMessage(result.message || 'Payment verification failed.');
          setDebugInfo(JSON.stringify(result, null, 2));
        }
      } catch (err) {
        setStage('failed');
        setErrorMessage('Could not reach verification server.');
        setDebugInfo(err.message);
      }
    };

    verify();
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, []);

  const ui       = DISPENSE_UI[dispenseStatus] || DISPENSE_UI.queued;
  const canLeave = stage === 'success' ? ui.canLeave : true;
  const timedOut = stage === 'success' && pollCount > 40 &&
    (dispenseStatus === 'queued' || dispenseStatus === 'dispensing');

  return (
    <div className="payment-result-page">
      <div className={`payment-result-card ${stage}`}>

        {/* ── VERIFYING ── */}
        {stage === 'verifying' && (
          <div className="verify-state">
            <div className="result-spinner"></div>
            <h2>Verifying Payment…</h2>
            <p>Please wait. Do not close this page.</p>
          </div>
        )}

        {/* ── SUCCESS ── */}
        {stage === 'success' && (
          <>
            <div className="payment-confirmed-badge">
              <span className="badge-check">✓</span>
              <span>Payment Confirmed</span>
            </div>

            {transactionId && (
              <p className="txn-id">
                Txn: <strong>{transactionId}</strong>
              </p>
            )}

            {/* Dispense status card */}
            <div className="dispense-card"
              style={{ borderColor: ui.color, background: ui.bg }}>
              <div className="dispense-card-icon">{ui.icon}</div>
              <div className="dispense-card-content">
                <h3 style={{ color: ui.color }}>{ui.title}</h3>
                <p style={{ color: ui.color }}>{ui.message}</p>
              </div>
              {!ui.canLeave && (
                <div className="dispense-card-spinner"
                  style={{
                    borderTopColor: ui.color,
                    borderColor: `${ui.color}33`
                  }}>
                </div>
              )}
            </div>

            {/* Timeout warning */}
            {timedOut && (
              <div className="timeout-warning">
                ⚠️ Machine is taking longer than expected.
                Please press the help button or contact staff.
                <br />
                <small>Your payment was successful.</small>
              </div>
            )}

            {/* Order summary */}
            {orderItems.length > 0 && (
              <div className="order-summary-box">
                <h4>Your Order</h4>
                {orderItems.map((item, i) => (
                  <div key={i} className="order-summary-row">
                    <span>{item.name} × {item.quantity}</span>
                    <span>Rs. {(item.price * item.quantity).toFixed(2)}</span>
                  </div>
                ))}
                <div className="order-summary-total">
                  <span>Total Paid</span>
                  <span>Rs. {parseFloat(totalAmount).toFixed(2)}</span>
                </div>
              </div>
            )}

            {/* Back button — locked until dispensed */}
            <div className="back-btn-wrapper">
              {!canLeave && (
                <p className="please-wait-text">
                  🔒 Please stay on this page until your items are dispensed
                </p>
              )}
              <button
                className={`result-btn ${!canLeave ? 'btn-disabled' : ''}`}
                onClick={() => canLeave && navigate('/')}
                disabled={!canLeave}
              >
                {canLeave ? '🏠 Back to Store' : '⏳ Waiting for Dispense…'}
              </button>
            </div>
          </>
        )}

        {/* ── FAILED ── */}
        {stage === 'failed' && (
          <>
            <div className="result-icon fail-icon">✕</div>
            <h2>Payment Failed</h2>
            <p>{errorMessage}</p>
            {debugInfo && (
              <details style={{ marginTop: 12, textAlign: 'left' }}>
                <summary style={{ cursor: 'pointer', color: '#718096', fontSize: '13px' }}>
                  Technical details
                </summary>
                <pre style={{
                  fontSize: '11px', background: '#f7fafc', padding: '10px',
                  borderRadius: '6px', overflowX: 'auto', whiteSpace: 'pre-wrap',
                  marginTop: 8, color: '#4a5568',
                }}>{debugInfo}</pre>
              </details>
            )}
            <button className="result-btn" onClick={() => navigate('/')}>
              Try Again
            </button>
          </>
        )}

      </div>
    </div>
  );
};

export default PaymentSuccess;