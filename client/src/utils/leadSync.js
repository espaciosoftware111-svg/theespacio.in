import axios from 'axios';

/**
 * Submits a lead payload to the backend API and falls back to the direct
 * Google Apps Script webhook if the backend is unreachable or failed to sync
 * the lead to Google Sheets.
 *
 * @param {object} backendPayload - Payload for POST /api/leads
 * @param {object} directSheetPayload - Flattened payload for the Apps Script webhook
 * @returns {Promise<{ backendSynced: boolean, sheetSyncedByBackend: boolean, fallbackDispatched: boolean }>}
 */
export async function submitLeadWithFallback(backendPayload, directSheetPayload) {
  let backendSynced = false;
  let sheetSyncedByBackend = false;

  try {
    const res = await axios.post('/api/leads', backendPayload, { timeout: 12000 });
    backendSynced = true;
    sheetSyncedByBackend = Boolean(res?.data?.data?.sheetSynced);
  } catch (err1) {
    try {
      const res2 = await axios.post('/leads', backendPayload, { timeout: 12000 });
      backendSynced = true;
      sheetSyncedByBackend = Boolean(res2?.data?.data?.sheetSynced);
    } catch (err2) {
      console.warn('Backend leads sync notice:', err2?.message || err1?.message);
    }
  }

  const directWebhook = import.meta.env.VITE_GOOGLE_SHEET_WEBHOOK_URL;
  let fallbackDispatched = false;

  if ((!backendSynced || !sheetSyncedByBackend) && directWebhook && directWebhook.startsWith('http')) {
    try {
      await fetch(directWebhook, {
        method: 'POST',
        mode: 'no-cors',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(directSheetPayload)
      });
      fallbackDispatched = true;
    } catch (whErr) {
      console.warn('Direct Google Sheets fallback notice:', whErr?.message);
    }
  }

  return { backendSynced, sheetSyncedByBackend, fallbackDispatched };
}
