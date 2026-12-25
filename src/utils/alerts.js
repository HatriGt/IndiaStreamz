const axios = require('axios');
const logger = require('./logger');

/**
 * Post an alert to ALERT_WEBHOOK_URL when set. The body carries both
 * `content` (Discord) and `text` (Slack, ntfy-compatible relays), so one
 * webhook URL from either works. Never throws.
 */
async function notify(message) {
  const url = process.env.ALERT_WEBHOOK_URL;
  if (!url) return false;
  try {
    await axios.post(url, { content: message, text: message }, { timeout: 10000 });
    return true;
  } catch (error) {
    logger.warn(`[ALERT] Webhook failed: ${error.message}`);
    return false;
  }
}

module.exports = { notify };
