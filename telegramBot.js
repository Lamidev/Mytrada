// telegramBot.js
/**
 * Interactive Telegram Remote Control & Inbound Command Engine for Mytrada
 * Provides bidirectional communication with the operator via Telegram.
 *
 * Supported Commands:
 *  - /status         : Live Equity, Today PnL, Target status, Cooldowns
 *  - /trades         : Live Active Positions, Entry, TP, SL, Floating distance
 *  - /target <amt>   : Set/Update dynamic daily profit target (e.g. /target 250, /target off)
 *  - /lock           : Lock in today's current profit and stop trading until midnight
 *  - /pause          : Manually pause trading (sticky pause until /resume)
 *  - /resume         : Clear pause and daily lock, resume trading immediately
 *  - /risk <pct>     : Dynamically adjust risk percentage per trade (e.g. /risk 1.5)
 *  - /cooldown <sym> : Set manual cooldown for a pair (e.g. /cooldown BOOM300N 60)
 *  - /be             : Move Stop Loss on all open positions to Breakeven
 *  - /help           : Show available commands
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const config = require('./config');

const GOLD_STATE_FILE = path.join(__dirname, 'cache', 'gold_state.json');
const GOLD_TRADES_FILE = path.join(__dirname, 'cache', 'gold_active_trades.json');

function getGoldState() {
  if (fs.existsSync(GOLD_STATE_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(GOLD_STATE_FILE, 'utf8'));
    } catch (e) {}
  }
  return { mode: 'PAPER', isPaused: false };
}

function setGoldState(state) {
  try {
    fs.writeFileSync(GOLD_STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch (e) {}
}

function getGoldTrades() {
  if (fs.existsSync(GOLD_TRADES_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(GOLD_TRADES_FILE, 'utf8'));
    } catch (e) {}
  }
  return [];
}

let isPolling = false;
let lastUpdateId = 0;
const recentOutboundAlerts = new Map();
const TELEGRAM_LOGS_DIR = path.join(__dirname, 'cache', 'telegram_logs');

function stripTelegramHTML(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"');
}

function getLocalDateAndTime(date = new Date()) {
  const offset = config.TIMEZONE_OFFSET_HOURS !== undefined ? config.TIMEZONE_OFFSET_HOURS : 1;
  const local = new Date(date.getTime() + offset * 3600000);
  const iso = local.toISOString();
  return {
    dateStr: iso.split('T')[0],
    timeStr: iso.split('T')[1].slice(0, 8)
  };
}

function appendToTelegramLog(text) {
  try {
    if (!fs.existsSync(TELEGRAM_LOGS_DIR)) {
      fs.mkdirSync(TELEGRAM_LOGS_DIR, { recursive: true });
    }
    const { dateStr, timeStr } = getLocalDateAndTime();
    const clean = stripTelegramHTML(text).trim();
    if (!clean) return;
    const logFile = path.join(TELEGRAM_LOGS_DIR, `${dateStr}.txt`);
    const entry = `[${timeStr}]\n${clean}\n\n`;
    fs.appendFileSync(logFile, entry, 'utf8');
  } catch (e) {}
}

/**
 * Dispatches an outbound HTML message to the configured Telegram Chat
 */
function sendTelegramMessage(text, msgOptions = {}) {
  return new Promise((resolve) => {
    const botToken = config.TELEGRAM && config.TELEGRAM.BOT_TOKEN;
    const chatId   = config.TELEGRAM && config.TELEGRAM.CHAT_ID;

    if (!botToken || !chatId) {
      return resolve(false);
    }

    // 🛡️ Deduplication Guard: Drop identical messages dispatched within 8 seconds
    const cleanKey = String(text || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    const now = Date.now();
    const lastSent = recentOutboundAlerts.get(cleanKey);
    if (lastSent && (now - lastSent < 8000)) {
      console.warn(`[telegramBot] 🛡️ Blocked duplicate Telegram message within 8s: ${cleanKey.slice(0, 70)}...`);
      return resolve(true);
    }
    recentOutboundAlerts.set(cleanKey, now);

    // Prune stale cache entries older than 60 seconds
    if (recentOutboundAlerts.size > 200) {
      for (const [k, ts] of recentOutboundAlerts.entries()) {
        if (now - ts > 60000) recentOutboundAlerts.delete(k);
      }
    }

    const payload = JSON.stringify({
      chat_id: chatId,
      text: text,
      parse_mode: 'HTML',
      disable_web_page_preview: true
    });

    const options = {
      hostname: 'api.telegram.org',
      port: 443,
      path: `/bot${botToken}/sendMessage`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      },
      timeout: 10000
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode === 200) {
          if (!msgOptions.skipLog) appendToTelegramLog(text);
          resolve(true);
        } else if (res.statusCode === 400) {
          // 🛡️ Fail-Safe: If HTML entity parsing fails, retry as sanitized text so signal is never lost
          console.warn(`[telegramBot] Outbound HTML failed (400): ${data}. Retrying as plain text...`);
          const plainText = String(text || '').replace(/<[^>]+>/g, '');
          const fallbackPayload = JSON.stringify({
            chat_id: chatId,
            text: plainText,
            disable_web_page_preview: true
          });
          const fbReq = https.request({
            ...options,
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(fallbackPayload)
            }
          }, (fbRes) => {
            if (fbRes.statusCode === 200 && !msgOptions.skipLog) appendToTelegramLog(text);
            resolve(fbRes.statusCode === 200);
          });
          fbReq.on('error', () => resolve(false));
          fbReq.write(fallbackPayload);
          fbReq.end();
        } else {
          console.warn(`[telegramBot] Outbound message failed (${res.statusCode}):`, data);
          resolve(false);
        }
      });
    });

    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.write(payload);
    req.end();
  });
}

/**
 * Dispatches a text/audit file attachment directly to the configured Telegram Chat
 */
function sendTelegramDocument(fileBufferOrPath, filename, caption = '') {
  return new Promise((resolve) => {
    const botToken = config.TELEGRAM && config.TELEGRAM.BOT_TOKEN;
    const chatId = config.TELEGRAM && config.TELEGRAM.CHAT_ID;
    if (!botToken || !chatId) return resolve(false);

    const sendDocWithCaption = (capText, parseMode = 'HTML') => {
      return new Promise((subResolve) => {
        try {
          const fileBuf = Buffer.isBuffer(fileBufferOrPath)
            ? fileBufferOrPath
            : fs.readFileSync(fileBufferOrPath);
          const boundary = '----MytradaBoundary' + Date.now().toString(16);
          const parts = [];

          parts.push(Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n${chatId}\r\n`
          ));

          if (capText) {
            const trimmedCap = capText.length > 1000 ? capText.slice(0, 995) + '...' : capText;
            let capPart = `--${boundary}\r\nContent-Disposition: form-data; name="caption"\r\n\r\n${trimmedCap}\r\n`;
            if (parseMode) {
              capPart += `--${boundary}\r\nContent-Disposition: form-data; name="parse_mode"\r\n\r\n${parseMode}\r\n`;
            }
            parts.push(Buffer.from(capPart));
          }

          parts.push(Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="${filename}"\r\nContent-Type: text/plain\r\n\r\n`
          ));
          parts.push(fileBuf);
          parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));

          const body = Buffer.concat(parts);
          const options = {
            hostname: 'api.telegram.org',
            port: 443,
            path: `/bot${botToken}/sendDocument`,
            method: 'POST',
            headers: {
              'Content-Type': `multipart/form-data; boundary=${boundary}`,
              'Content-Length': body.length
            },
            timeout: 25000
          };

          const req = https.request(options, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
              if (res.statusCode === 200) {
                subResolve(true);
              } else if (res.statusCode === 400 && parseMode === 'HTML') {
                console.warn(`[telegramBot] sendDocument HTML failed (${res.statusCode}): ${data}. Retrying with plain caption...`);
                const plainCap = String(capText || '').replace(/<[^>]+>/g, '');
                sendDocWithCaption(plainCap, null).then(subResolve);
              } else {
                console.warn(`[telegramBot] sendDocument failed (${res.statusCode}):`, data);
                subResolve(false);
              }
            });
          });

          req.on('error', (err) => {
            console.warn('[telegramBot] sendDocument req error:', err.message);
            subResolve(false);
          });
          req.on('timeout', () => { req.destroy(); subResolve(false); });
          req.write(body);
          req.end();
        } catch (e) {
          console.warn('[telegramBot] sendTelegramDocument error:', e.message);
          subResolve(false);
        }
      });
    };

    sendDocWithCaption(caption, 'HTML').then(resolve);
  });
}

/**
 * Splits and sends long plain-text digests across multiple Telegram messages cleanly
 */
async function sendLongTelegramText(text) {
  const MAX_CHUNK = 3800;
  const lines = String(text || '').split('\n');
  let buffer = '';
  for (const line of lines) {
    if ((buffer.length + line.length + 1) > MAX_CHUNK && buffer.length > 0) {
      await sendTelegramMessage(buffer, { skipLog: true });
      buffer = line;
      await new Promise(r => setTimeout(r, 400));
    } else {
      buffer = buffer ? `${buffer}\n${line}` : line;
    }
  }
  if (buffer) {
    await sendTelegramMessage(buffer, { skipLog: true });
  }
}

/**
 * Fetch incoming updates from Telegram API via Long-Polling
 */
function fetchUpdates(offset = 0) {
  return new Promise((resolve) => {
    const botToken = config.TELEGRAM && config.TELEGRAM.BOT_TOKEN;
    if (!botToken) return resolve([]);

    const options = {
      hostname: 'api.telegram.org',
      port: 443,
      path: `/bot${botToken}/getUpdates?offset=${offset}&timeout=20`,
      method: 'GET',
      timeout: 30000
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode === 200) {
          try {
            const parsed = JSON.parse(data);
            if (parsed.ok && Array.isArray(parsed.result)) {
              return resolve(parsed.result);
            }
          } catch (e) {}
        }
        resolve([]);
      });
    });

    req.on('error', () => resolve([]));
    req.on('timeout', () => { req.destroy(); resolve([]); });
    req.end();
  });
}

/**
 * Registers native slash commands menu in Telegram UI
 */
function registerTelegramCommands() {
  const botToken = config.TELEGRAM && config.TELEGRAM.BOT_TOKEN;
  if (!botToken) return;

  const commands = [
    { command: 'status', description: "Live equity, today's P&L, active engines & state" },
    { command: 'memory', description: "GodEyes Institutional SMC Memory Brain & Macro Anchors" },
    { command: 'strategy', description: "Strategy switch: /strategy 6pro | 5b | both | none" },
    { command: 'mode', description: "Execution mode: /mode paper | live" },
    { command: 'gold', description: "Gold Scalper status, forward-test & controls" },
    { command: 'trades', description: "Live active positions & distance to TP/SL" },
    { command: 'report', description: "Daily performance summary report" },
    { command: 'weekly', description: "Weekly performance report (Mon-Sun daily breakdown)" },
    { command: 'export', description: "Export day's trades & signals as .txt: /export [YYYY-MM-DD|yesterday]" },
    { command: 'logs', description: "Pull day's trade logs (.txt or '/logs chat')" },
    { command: 'sync', description: "Push today's trades & Telegram logs to GitHub for AI review" },
    { command: 'target', description: "Set daily target: /target 250 (or /target off)" },
    { command: 'maxloss', description: "Set max loss floor: /maxloss 150 (or /maxloss off)" },
    { command: 'cooldown', description: "Set pair cooldown: /cooldown CRASH1000 25 [live|paper]" },
    { command: 'pause', description: "Pause scanning: /pause | /pause CRASH1000 25 | /pause 5b | /pause 6pro" },
    { command: 'stopall', description: "Halt all engines: /stopall (stops 5b, 6pro, gold, live & paper)" },
    { command: 'resumeall', description: "Resume all engines: /resumeall (resumes 5b, 6pro, gold)" },
    { command: 'resume', description: "Resume scanning: /resume | /resume CRASH1000 | /resume 6pro" },
    { command: 'resettoday', description: "Reset today's session: clear trades & set balance ($5,114.16)" },
    { command: 'closeall', description: "Emergency exit: Close all open positions at market" },
    { command: 'help', description: "Show clean command control center" }
  ];

  const payload = JSON.stringify({ commands });
  const options = {
    hostname: 'api.telegram.org',
    port: 443,
    path: `/bot${botToken}/setMyCommands`,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload)
    },
    timeout: 10000
  };

  const req = https.request(options, () => {});
  req.on('error', () => {});
  req.write(payload);
  req.end();
}

/**
 * Starts the inbound Telegram command listener
 * @param {Object} handlers Callbacks providing access to runner state
 */
async function startTelegramListener(handlers) {
  const botToken = config.TELEGRAM && config.TELEGRAM.BOT_TOKEN;
  const targetChatId = config.TELEGRAM && config.TELEGRAM.CHAT_ID;

  if (!botToken || !targetChatId) {
    console.warn("[telegramBot] Telegram credentials not configured. Inbound listener inactive.");
    return;
  }

  if (isPolling) return;
  isPolling = true;
  console.log(`📱 [telegramBot] Interactive Telegram Remote Control Listener active.`);

  // Auto-register slash commands menu with Telegram API
  try {
    registerTelegramCommands();
  } catch (e) {}

  // Drain old updates so we don't process stale past messages on restart
  try {
    const initialUpdates = await fetchUpdates(-1);
    if (initialUpdates.length > 0) {
      lastUpdateId = initialUpdates[initialUpdates.length - 1].update_id + 1;
    }
  } catch (e) {}

  while (isPolling) {
    try {
      const updates = await fetchUpdates(lastUpdateId);
      for (const update of updates) {
        lastUpdateId = update.update_id + 1;

        if (!update.message || !update.message.text) continue;

        const chatId = update.message.chat.id.toString();
        // Restrict strictly to authorized operator chat ID
        if (chatId !== targetChatId.toString()) {
          console.warn(`[telegramBot] Unauthorized access attempt from Chat ID: ${chatId}`);
          continue;
        }

        const rawText = update.message.text.trim();
        await handleCommand(rawText, handlers);
      }
    } catch (err) {
      // Quiet recovery from temporary connection drops
    }

    // Brief throttle before next poll
    await new Promise(r => setTimeout(r, 1000));
  }
}

/**
 * Parses and handles commands from the operator
 */
async function handleCommand(rawText, handlers) {
  const parts = rawText.split(/\s+/);
  const command = parts[0].toLowerCase().split('@')[0]; // strip bot username if any
  const arg1 = parts[1];
  const arg2 = parts[2];
  const arg3 = parts[3];

  switch (command) {
    case '':
    case '/':
    case '/menu':
    case '/commands':
    case '/start':
    case '/help': {
      const helpMsg = [
        `👑 <b>[MYTRADA CONTROL CENTER]</b>`,
        `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
        `📊 <b>MONITORING:</b>`,
        `• <code>/status</code> ➜ Balance, today's PnL, active engines & locks`,
        `• <code>/memory</code> ➜ GodEyes Neural Memory Brain & Macro Anchors`,
        `• <code>/health</code> ➜ Multi-pair health scorecard & quarantine status`,
        `• <code>/trades</code> ➜ Live open trades & distance to TP/SL`,
        `• <code>/gold</code> ➜ Gold Flash Scalper status & positions`,
        `• <code>/report</code> ➜ Today's performance report (or <code>/report weekly</code>)`,
        `• <code>/weekly</code> ➜ Weekly performance report (Mon-Sun daily breakdown)`,
        `• <code>/export [date]</code> ➜ Export full day's signals & trades (.txt file)`,
        `• <code>/logs [date] chat</code> ➜ Print full day's trade logs directly in chat`,
        `• <code>/sync</code> ➜ Push today's live logs & trade ledger to GitHub for AI review`,
        `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
        `🏛️ <b>STRATEGY & MODES:</b>`,
        `• <code>/strategy both</code> (or <code>/strategy dual</code>) ➜ Dual-Desk Live (5B Pro + Strategy SMC — 50/50 Equity Split)`,
        `• <code>/strategy smc</code> ➜ Launch Strategy SMC (15M Liquidity Sweeps & 5M Rejections)`,
        `• <code>/strategy 5b</code> ➜ Launch Strategy 5B Pro`,
        `• <code>/strategy 6</code> ➜ Launch Strategy 6 (Structural Momentum Sniper)`,
        `• <code>/strategy tri</code> ➜ Launch Tri-Engine Test Sandbox (ALL PAPER)`,
        `• <code>/strategy none</code> ➜ Put bot into Standby (0 entries)`,
        `• <code>/mode live</code> | <code>/mode paper</code> ➜ Global execution mode`,
        `• <code>/mode 5b live</code> | <code>/mode 5b paper</code> ➜ 5B Pro desk execution mode`,
        `• <code>/mode smc live</code> | <code>/mode smc paper</code> ➜ Strategy SMC desk execution mode`,
        `• <code>/mode gold paper</code> | <code>/mode gold live</code> ➜ Gold mode`,
        `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
        `🛡️ <b>RISK, QUARANTINE & DESK CONTROLS:</b>`,
        `• <code>/risk 3.0</code> ➜ Set risk % anchored to account equity`,
        `• <code>/autotarget 3 3</code> ➜ Auto target & loss floor (e.g. 3 wins / 3 losses)`,
        `• <code>/target 3w</code> ➜ Override daily profit target (e.g. <code>/target 908.43</code>)`,
        `• <code>/maxloss 3l</code> ➜ Override daily max loss floor (e.g. <code>/maxloss 698.79</code>)`,
        `• <code>/lock 5b</code> | <code>/lock smc</code> | <code>/lock all</code> ➜ Lock daily profits & halt engine`,
        `• <code>/quarantine &lt;sym&gt; [5b|smc]</code> ➜ Quarantine pair specifically for 5B or SMC`,
        `• <code>/unquarantine &lt;sym&gt; [5b|smc]</code> ➜ Restore pair specifically for 5B or SMC`,
        `• <code>/promote CRASH150N</code> ➜ Graduate incubation pair to Live Trading`,
        `• <code>/demote CRASH150N</code> ➜ Demote pair back to Incubation Sandbox`,
        `• <code>/resettoday [bal]</code> ➜ Reset today's trades & restore starting balance`,
        `• <code>/be</code> ➜ Move SL on open trades to Breakeven ($0 risk)`,
        `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
        `⚡ <b>CONTROL & EMERGENCY:</b>`,
        `• <code>/cooldown CRASH1000 25</code> ➜ Put pair in temporary cooldown (e.g. 25 mins)`,
        `• <code>/pause CRASH1000 [mins]</code> ➜ Pause pair scanning for X minutes (defaults to 60m)`,
        `• <code>/resume CRASH1000</code> ➜ Clear cooldown/lockout on pair & resume scanning`,
        `• <code>/stopall</code> (or <code>/halt</code>, <code>/pause</code>) ➜ Emergency complete halt: stops all strategies & Gold`,
        `• <code>/resumeall</code> (or <code>/resume</code>) ➜ Resume all strategy engines and scanners`,
        `• <code>/pause 5b</code> | <code>/pause smc</code> | <code>/pause gold</code> ➜ Pause specific engine`,
        `• <code>/resume 5b</code> | <code>/resume smc</code> | <code>/resume gold</code> ➜ Resume specific engine`,
        `• <code>/closeall</code> ➜ Close all active trades immediately at market`,
        `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`
      ].join('\n');
      await sendTelegramMessage(helpMsg);
      break;
    }

    case '/strategy':
    case '/strat': {
      if (!arg1) {
        const cur = handlers.getActiveStrategy ? handlers.getActiveStrategy() : 'BOTH';
        let label = '⚡ <b>DUAL-DESK LIVE ENGINE (5B Pro + Strategy SMC — 50/50 Allocation)</b>';
        if (cur === 'STRATEGY_6') label = '🛡️ <b>Strategy 6 Only (Structural Momentum Sniper)</b>';
        else if (cur === 'STRATEGY_6_PRO') label = '🔬 <b>Strategy SMC Only (15M Liquidity Sweep & 5M Rejection)</b>';
        else if (cur === 'STRATEGY_5B') label = '🚀 <b>Strategy 5B Pro Only</b>';
        else if (cur === 'TRI_ENGINE') label = '⚡ <b>TRI-ENGINE TEST SANDBOX (ALL PAPER)</b>';

        await sendTelegramMessage([
          `🏛️ <b>[MYTRADA ACTIVE STRATEGY ENGINE]</b>`,
          `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
          `• <b>Current Configuration:</b> ${label}`,
          `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
          `🚀 <b>Strategy 5B Pro:</b> Value-Zone Spike Exhaustion Sniper ($7,764.23 USD / $232.93 Risk)`,
          `🔬 <b>Strategy SMC:</b> 15M Liquidity Sweeps & 5M Rejection ($7,764.23 USD / $232.93 Risk)`,
          `🛡️ <b>Strategy 6:</b> Structural Momentum Sniper (Lower Highs/Higher Lows)`,
          `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
          `💡 <b>Commands:</b>`,
          `• <code>/strategy both</code> (or <code>/strategy dual</code>) — Run Dual-Desk LIVE (50/50 Equity Split)`,
          `• <code>/strategy 5b</code> — Run Strategy 5B Pro exclusively`,
          `• <code>/strategy smc</code> — Run Strategy SMC exclusively`,
          `• <code>/strategy tri</code> — Run ALL THREE concurrently in Paper Sandbox`,
          `• <code>/strategy none</code> — Put engines in Standby`
        ].join('\n'));
        break;
      }
      const choice = arg1.toLowerCase();
      if (choice === 'both' || choice === 'dual' || choice.includes('both') || choice.includes('dual')) {
        if (handlers.setActiveStrategy) handlers.setActiveStrategy('BOTH');
        await sendTelegramMessage([
          `⚡ <b>[DUAL-DESK LIVE ENGINE ACTIVATED]</b>`,
          `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
          `• 🚀 <b>Strategy 5B Pro:</b> 🟢 <b>LIVE REAL TRADING</b> ($7,764.23 USD Allocation • $232.93 Risk)`,
          `• 🔬 <b>Strategy SMC:</b> 🟢 <b>LIVE REAL TRADING</b> ($7,764.23 USD Allocation • $232.93 Risk)`,
          `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
          `🛡️ <i>Both engines are actively trading independently with 50/50 balance allocation and independent circuit breakers!</i>`
        ].join('\n'));
      } else if (choice.includes('tri') || choice.includes('all')) {
        if (handlers.setActiveStrategy) handlers.setActiveStrategy('TRI_ENGINE');
        await sendTelegramMessage([
          `⚡ <b>[TRI-ENGINE TEST SANDBOX ACTIVATED]</b>`,
          `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
          `• 🛡️ <b>Strategy 6:</b> <b>PAPER FORWARD TEST</b> (Structural Sniper)`,
          `• 🚀 <b>Strategy 5B Pro:</b> <b>PAPER FORWARD TEST</b> (Spike Exhaustion)`,
          `• 🔬 <b>Strategy SMC:</b> <b>PAPER FORWARD TEST</b> (Liquidity Sweeps)`,
          `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
          `🧪 <i>All 3 engines are actively scanning in parallel with $0 real capital risk!</i>`
        ].join('\n'));
      } else if (choice === '6' || choice.includes('strat6') || choice.includes('strategy6')) {
        if (handlers.setActiveStrategy) handlers.setActiveStrategy('STRATEGY_6');
        await sendTelegramMessage(`🛡️ <b>[STRATEGY SWITCHED ➔ STRATEGY 6]</b>\nBot is now scanning exclusively with <b>Strategy 6 (Structural Momentum Sniper)</b>.`);
      } else if (choice.includes('sweep') || choice.includes('smc') || choice.includes('sandbox') || choice.includes('paper') || choice.includes('6pro')) {
        if (handlers.setActiveStrategy) handlers.setActiveStrategy('STRATEGY_6_PRO');
        await sendTelegramMessage(`🔬 <b>[STRATEGY SWITCHED ➔ STRATEGY SMC]</b>\nBot is now scanning exclusively with <b>Strategy SMC (15M Liquidity Sweep & 5M Rejection)</b>.`);
      } else if (choice.includes('5') || choice.includes('5b')) {
        if (handlers.setActiveStrategy) handlers.setActiveStrategy('STRATEGY_5B');
        await sendTelegramMessage(`🚀 <b>[STRATEGY SWITCHED ➔ STRATEGY 5B PRO]</b>\nBot is now scanning exclusively with <b>Strategy 5B Pro</b>.`);
      } else if (choice.includes('none') || choice.includes('off') || choice.includes('standby')) {
        if (handlers.setActiveStrategy) handlers.setActiveStrategy('NONE');
        await sendTelegramMessage(`🟡 <b>[MYTRADA ENGINE IN STANDBY]</b>\nMarket scanning halted. Bot is awaiting your /strategy command.`);
      } else {
        await sendTelegramMessage(`⚠️ Unknown strategy option. Use <code>/strategy both</code>, <code>/strategy 5b</code>, <code>/strategy smc</code>, <code>/strategy tri</code>, or <code>/strategy none</code>.`);
      }
      break;
    }

    case '/mode': {
      if (!arg1) {
        const curStrat = handlers.getActiveStrategy ? handlers.getActiveStrategy() : 'BOTH';
        const curMode = handlers.getExecutionMode ? handlers.getExecutionMode() : 'LIVE';
        const gState = getGoldState();
        await sendTelegramMessage([
          `🧪 <b>[MYTRADA EXECUTION MODES]</b>`,
          `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
          `• <b>Boom/Crash Strategy:</b> <code>${curStrat}</code>`,
          `• <b>Boom/Crash Mode:</b> <code>${curMode}</code>`,
          `• <b>Gold Scalper Mode:</b> <code>${gState.mode || 'PAPER'} (${gState.isPaused ? '⏸️ PAUSED' : '🟢 ACTIVE'})</code>`,
          `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
          `💡 <b>Commands:</b>`,
          `• <code>/mode live</code> — Global Boom/Crash Live Real Trading`,
          `• <code>/mode paper</code> — Global Boom/Crash Paper Sandbox ($0 risk)`,
          `• <code>/mode 5b live</code> | <code>/mode 5b paper</code> — Toggle 5B Pro desk`,
          `• <code>/mode smc live</code> | <code>/mode smc paper</code> — Toggle Strategy SMC desk`,
          `• <code>/mode gold paper</code> | <code>/mode gold live</code>`
        ].join('\n'));
        break;
      }
      const mChoice = arg1.toLowerCase();
      const mTarget = arg2 ? arg2.toLowerCase() : null;

      if (mChoice.includes('gold') && mTarget) {
        const isPaper = mTarget.includes('paper') || mTarget.includes('test');
        const gState = getGoldState();
        gState.mode = isPaper ? 'PAPER' : 'LIVE';
        setGoldState(gState);
        await sendTelegramMessage(`🥇 <b>Gold Scalper Mode updated to:</b> <code>${isPaper ? '🔬 PAPER FORWARD TEST ($0 Risk)' : '🟢 LIVE REAL TRADING'}</code>`);
      } else if (mChoice.includes('5b') && mTarget) {
        const isPaper = mTarget.includes('paper') || mTarget.includes('test');
        if (handlers.setStrategyMode) {
          handlers.setStrategyMode('5b', isPaper ? 'PAPER' : 'LIVE');
        }
        await sendTelegramMessage(`🚀 <b>Strategy 5B Pro Mode updated to:</b> <code>${isPaper ? '🔬 PAPER SANDBOX ($0 Risk)' : '🟢 LIVE REAL TRADING'}</code>`);
      } else if ((mChoice.includes('sweep') || mChoice.includes('smc') || mChoice.includes('6pro') || mChoice.includes('6')) && mTarget) {
        const isPaper = mTarget.includes('paper') || mTarget.includes('test');
        if (handlers.setStrategyMode) {
          handlers.setStrategyMode('6pro', isPaper ? 'PAPER' : 'LIVE');
        }
        await sendTelegramMessage(`🔬 <b>Strategy SMC Mode updated to:</b> <code>${isPaper ? '🔬 PAPER SANDBOX ($0 Risk)' : '🟢 LIVE REAL TRADING'}</code>`);
      } else if (mChoice.includes('paper') || mChoice.includes('test') || mChoice.includes('sandbox')) {
        if (handlers.setExecutionMode) handlers.setExecutionMode('PAPER');
        await sendTelegramMessage(`🔬 <b>[GLOBAL MODE ➔ PAPER SANDBOX]</b>\nAll signals across all strategies will now run as <b>Forward Test Setups ($0 real equity at risk)</b>.`);
      } else if (mChoice.includes('live') || mChoice.includes('real')) {
        if (handlers.setExecutionMode) handlers.setExecutionMode('LIVE');
        await sendTelegramMessage(`🟢 <b>[GLOBAL MODE ➔ LIVE REAL TRADING]</b>\nSignals will now execute with <b>Real Live Account Equity (50/50 Dual-Desk Allocation)</b>.`);
      } else {
        await sendTelegramMessage(`⚠️ Unknown mode command. Use <code>/mode live</code>, <code>/mode paper</code>, <code>/mode 5b live</code>, <code>/mode smc live</code>, or <code>/mode gold paper</code>.`);
      }
      break;
    }

    case '/gold':
    case '/xauusd': {
      const gState = getGoldState();
      const gTrades = getGoldTrades();
      const isPaper = gState.mode === 'PAPER';
      const statusBadge = gState.isPaused ? '⏸️ <b>PAUSED</b>' : '🟢 <b>SCANNING (M1 Liquidity Engine)</b>';

      await sendTelegramMessage([
        `🥇 <b>[MYTRADA GOLD FLASH SCALPER MONITOR]</b>`,
        `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
        `• <b>Asset:</b> <code>Gold / USD (frxXAUUSD)</code>`,
        `• <b>Timeframe:</b> <code>1-Minute (M1 Flash Scalp)</code>`,
        `• <b>Engine State:</b> ${statusBadge}`,
        `• <b>Execution Mode:</b> <code>${isPaper ? '🔬 Paper Forward Test ($0 Risk)' : '🟢 Live Real Trading'}</code>`,
        `• <b>Active Positions:</b> <code>${gTrades.length} Trade(s) Open</code>`,
        `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
        `💡 <b>Commands:</b>`,
        `• <code>/pause gold</code> — Pause Gold Scalper scanning`,
        `• <code>/resume gold</code> — Resume Gold Scalper scanning`,
        `• <code>/mode gold paper</code> — Forward Test Gold ($0 Risk)`,
        `• <code>/mode gold live</code> — Live Real Trading on Gold`
      ].join('\n'));
      break;
    }

    case '/report': {
      if (arg1 && (arg1.toLowerCase() === 'weekly' || arg1.toLowerCase() === 'week')) {
        if (handlers.getWeeklyReport) {
          const reportHtml = handlers.getWeeklyReport();
          await sendTelegramMessage(reportHtml);
        } else {
          await sendTelegramMessage("⚠️ Weekly report handler not available.");
        }
      } else if (handlers.getDailyReport) {
        const reportHtml = handlers.getDailyReport(arg1);
        await sendTelegramMessage(reportHtml);
      }
      break;
    }

    case '/weekly': {
      if (handlers.getWeeklyReport) {
        const reportHtml = handlers.getWeeklyReport();
        await sendTelegramMessage(reportHtml);
      } else {
        await sendTelegramMessage("⚠️ Weekly report handler not available.");
      }
      break;
    }

    case '/export':
    case '/logs': {
      if (!handlers.getTradeExport) {
        await sendTelegramMessage("⚠️ Trade export handler not available.", { skipLog: true });
        break;
      }

      const rawArgs = [arg1, arg2].filter(Boolean).map(a => a.toLowerCase());
      const sendToChat = rawArgs.includes('chat') || rawArgs.includes('text') || rawArgs.includes('print');
      const dateArg = rawArgs.find(a => a !== 'chat' && a !== 'text' && a !== 'print');

      const { dateStr: todayStr } = getLocalDateAndTime();
      let targetDate = todayStr;
      if (dateArg === 'yesterday' || dateArg === 'yest') {
        const offset = config.TIMEZONE_OFFSET_HOURS !== undefined ? config.TIMEZONE_OFFSET_HOURS : 1;
        const yest = new Date(Date.now() + offset * 3600000 - 86400000);
        targetDate = yest.toISOString().split('T')[0];
      } else if (dateArg && /^\d{4}-\d{2}-\d{2}$/.test(dateArg)) {
        targetDate = dateArg;
      }

      const exp = handlers.getTradeExport(targetDate);
      if (sendToChat) {
        await sendLongTelegramText(exp.content);
      } else {
        const s5bLive = exp.s5bLiveStats || { trades: 0, wins: 0, losses: 0, winRate: '0.0', netUSD: 0, netR: 0 };
        const s5bPaper = exp.s5bPaperStats || { trades: 0, wins: 0, losses: 0, winRate: '0.0', netUSD: 0, netR: 0 };
        const smcLive = exp.smcLiveStats || { trades: 0, wins: 0, losses: 0, winRate: '0.0', netUSD: 0, netR: 0 };
        const smcPaper = exp.smcPaperStats || { trades: 0, wins: 0, losses: 0, winRate: '0.0', netUSD: 0, netR: 0 };

        const s5bLiveSign = s5bLive.netUSD >= 0 ? '+' : '-';
        const s5bLiveRSign = s5bLive.netR > 0 ? '+' : '';
        const s5bPaperSign = s5bPaper.netUSD >= 0 ? '+' : '-';
        const s5bPaperRSign = s5bPaper.netR > 0 ? '+' : '';

        const smcLiveSign = smcLive.netUSD >= 0 ? '+' : '-';
        const smcLiveRSign = smcLive.netR > 0 ? '+' : '';
        const smcPaperSign = smcPaper.netUSD >= 0 ? '+' : '-';
        const smcPaperRSign = smcPaper.netR > 0 ? '+' : '';

        const totalLiveUSD = (s5bLive.netUSD || 0) + (smcLive.netUSD || 0);
        const totalLiveR = (s5bLive.netR || 0) + (smcLive.netR || 0);
        const totalLiveWins = (s5bLive.wins || 0) + (smcLive.wins || 0);
        const totalLiveLosses = (s5bLive.losses || 0) + (smcLive.losses || 0);
        const totalLiveTrades = totalLiveWins + totalLiveLosses;
        const totalLiveWR = totalLiveTrades > 0 ? ((totalLiveWins / totalLiveTrades) * 100).toFixed(1) : '0.0';
        const totalLiveSign = totalLiveUSD >= 0 ? '+' : '-';
        const totalLiveRSign = totalLiveR > 0 ? '+' : '';

        const captionLines = [
          `📋 <b>[MYTRADA TRADE EXPORT — ${exp.dateStr}]</b>`,
          `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
          `🚀 <b>DESK 1: STRATEGY 5B PRO</b>`,
          `  ├ 💰 <b>LIVE:</b> <code>${s5bLive.trades} Trades (${s5bLive.wins}W / ${s5bLive.losses}L • ${s5bLive.winRate}% WR) • ${s5bLiveSign}$${Math.abs(s5bLive.netUSD).toFixed(2)} (${s5bLiveRSign}${s5bLive.netR.toFixed(1)}R)</code>`,
          `  └ 🧪 <b>PAPER:</b> <code>${s5bPaper.trades} Trades (${s5bPaper.wins}W / ${s5bPaper.losses}L • ${s5bPaper.winRate}% WR) • ${s5bPaperSign}$${Math.abs(s5bPaper.netUSD).toFixed(2)} (${s5bPaperRSign}${s5bPaper.netR.toFixed(1)}R)</code>`,
          ``,
          `🔬 <b>DESK 2: STRATEGY SMC</b>`,
          `  ├ 💰 <b>LIVE:</b> <code>${smcLive.trades} Trades (${smcLive.wins}W / ${smcLive.losses}L • ${smcLive.winRate}% WR) • ${smcLiveSign}$${Math.abs(smcLive.netUSD).toFixed(2)} (${smcLiveRSign}${smcLive.netR.toFixed(1)}R)</code>`,
          `  └ 🧪 <b>PAPER:</b> <code>${smcPaper.trades} Trades (${smcPaper.wins}W / ${smcPaper.losses}L • ${smcPaper.winRate}% WR) • ${smcPaperSign}$${Math.abs(smcPaper.netUSD).toFixed(2)} (${smcPaperRSign}${smcPaper.netR.toFixed(1)}R)</code>`,
          `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
          `💵 <b>TOTAL REAL MONEY TODAY:</b>`,
          `• <code>${totalLiveSign}$${Math.abs(totalLiveUSD).toFixed(2)} USD (${totalLiveRSign}${totalLiveR.toFixed(1)}R • ${totalLiveWins}W / ${totalLiveLosses}L • ${totalLiveWR}% WR)</code>`
        ];

        if (exp.s6Stats && (exp.s6Stats.trades > 0 || exp.s6Stats.open > 0)) {
          const s6NetUSD = exp.s6Stats.netUSD || 0;
          const s6NetR = exp.s6Stats.netR || 0;
          const s6Sign = s6NetUSD >= 0 ? '+' : '-';
          const s6RSign = s6NetR > 0 ? '+' : '';
          captionLines.splice(5, 0,
            ``,
            `🛡️ <b>Strategy 6 (Break & Retest):</b>`,
            `• <code>${exp.s6Stats.trades} Trades (${exp.s6Stats.wins}W / ${exp.s6Stats.losses}L • ${exp.s6Stats.winRate}% WR) • ${s6Sign}$${Math.abs(s6NetUSD).toFixed(2)} (${s6RSign}${s6NetR.toFixed(1)}R)</code>`
          );
        }

        if (exp.otherPaperStats && (exp.otherPaperStats.trades > 0 || exp.otherPaperStats.open > 0)) {
          const otherSign = exp.otherPaperStats.netUSD >= 0 ? '+' : '-';
          const otherRSign = exp.otherPaperStats.netR >= 0 ? '+' : '';
          captionLines.push(
            ``,
            `🛡️ <b>Quarantine / Incubator (Paper):</b>`,
            `• <code>${exp.otherPaperStats.trades} Trades (${exp.otherPaperStats.wins}W / ${exp.otherPaperStats.losses}L) • ${otherSign}$${Math.abs(exp.otherPaperStats.netUSD).toFixed(2)} (${otherRSign}${exp.otherPaperStats.netR.toFixed(1)}R)</code>`
          );
        }

        if (exp.leaderText) {
          captionLines.push(
            `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
            `⚖️ <b>Lead:</b> <code>${exp.leaderText}</code>`
          );
        }

        captionLines.push(
          `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
          `💡 <i>Upload or paste this .txt file for instant AI review!</i>`
        );

        const caption = captionLines.join('\n');

        const sent = await sendTelegramDocument(
          Buffer.from(exp.content, 'utf8'),
          `mytrada_trades_${exp.dateStr}.txt`,
          caption
        );
        if (!sent) {
          await sendTelegramMessage("⚠️ File upload failed — printing trade digest inline:", { skipLog: true });
          await sendLongTelegramText(exp.content);
        }
      }
      break;
    }

    case '/sync': {
      if (!handlers.syncLogsToGit) {
        await sendTelegramMessage("⚠️ Git sync handler not available.", { skipLog: true });
        break;
      }
      const { dateStr: todayStr } = getLocalDateAndTime();
      const targetDate = (arg1 && /^\d{4}-\d{2}-\d{2}$/.test(arg1)) ? arg1 : todayStr;
      await sendTelegramMessage(`⏳ <i>Syncing ${targetDate} trades & Telegram feed to GitHub...</i>`, { skipLog: true });
      const res = await handlers.syncLogsToGit(targetDate);
      if (res && res.success) {
        await sendTelegramMessage(
          `✅ <b>[GITHUB SYNC COMPLETE — ${targetDate}]</b>\n` +
          `All live/paper trades & verbatim Telegram signals are now on GitHub.\n\n` +
          `💡 Tell Antigravity: <code>pull and review today's trades</code>`,
          { skipLog: true }
        );
      } else {
        await sendTelegramMessage(`⚠️ Sync skipped or failed: <code>${res ? res.error : 'Unknown'}</code>`, { skipLog: true });
      }
      break;
    }

    case '/memory':
    case '/godeyes': {
      const { loadMemory } = require('./godeyesMemory');
      const memory = loadMemory();
      const pairs = Object.keys(memory);

      const lines = [
        `🧠 <b>[MYTRADA GODEYES NEURAL MEMORY LEDGER]</b>`,
        `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
        `• <b>Cognitive Status:</b> 🟢 <b>ACTIVE & STREAMING</b>`,
        `• <b>Exhaustion Armor:</b> <code>15% Floor / 85% Ceiling</code>`,
        `• <b>Tracked Assets in Brain:</b> <code>${pairs.length} Elite Pairs</code>`,
        `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
        `📊 <b>MULTI-SESSION PAIR INTELLIGENCE (8-DAY):</b>`
      ];

      for (const sym of pairs) {
        const p = memory[sym];
        const s = p.stats || { wins: 0, losses: 0, winRate: 0, netR: 0 };
        const rating = p.healthRating || 'ACTIVE';
        lines.push(`• <b>${sym}</b> [${rating}]`);
        lines.push(`  ├ <b>8-Day Record:</b> <code>${s.wins}W / ${s.losses}L (${s.winRate}% WR • +${s.netR}R)</code>`);
        lines.push(`  └ <b>Macro Range:</b> <code>${(p.pdl || 0).toFixed(2)} ➔ ${(p.pdh || 0).toFixed(2)} (${(p.rangeSpan || 0).toFixed(2)} pts)</code>`);
      }

      lines.push(`<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`);
      lines.push(`🛡️ <i>Guards: Climax Reversal Traps Auto-Blocked in 6 Pro Sandbox.</i>`);
      lines.push(`📦 <i>Cloud Sync: Automated GitHub push at 00:05 UTC.</i>`);

      await sendTelegramMessage(lines.join('\n'));
      break;
    }

    case '/status': {
      if (handlers.getStatus) {
        const statusHtml = await handlers.getStatus();
        await sendTelegramMessage(statusHtml);
      }
      break;
    }

    case '/trades':
    case '/positions': {
      if (handlers.getActiveTrades) {
        const tradesHtml = await handlers.getActiveTrades();
        await sendTelegramMessage(tradesHtml);
      }
      break;
    }

    case '/target': {
      if (!arg1) {
        const currentTarget = handlers.getDailyTarget ? handlers.getDailyTarget() : 0;
        await sendTelegramMessage(`🎯 Current Daily Profit Target: <b>${currentTarget > 0 ? `$${currentTarget.toFixed(2)} USD` : 'Disabled (Full Session)'}</b>\n\nUsage: <code>/target 2w</code>, <code>/target 250</code>, or <code>/target off</code>`);
        break;
      }

      if (arg1.toLowerCase() === 'off' || arg1 === '0') {
        if (handlers.setDailyTarget) handlers.setDailyTarget(0);
        await sendTelegramMessage(`🎯 <b>Daily Profit Target Disabled.</b> Bot will scan for full session without daily cap.`);
      } else if (arg1.toLowerCase().endsWith('w')) {
        const wins = parseFloat(arg1);
        if (isNaN(wins) || wins <= 0) {
          await sendTelegramMessage(`⚠️ Invalid target wins multiplier. Example: <code>/target 3w</code> or <code>/target 5w</code>`);
        } else if (handlers.setAutoTargets && handlers.getAutoTargets) {
          const cur = handlers.getAutoTargets();
          const res = await handlers.setAutoTargets(wins, cur.maxLossMultiplier);
          await sendTelegramMessage([
            `🎯 <b>Daily Profit Target updated to:</b> <code>+$${res.dailyTargetUSD.toFixed(2)} USD</code> (${res.targetMultiplier} Wins • +${(res.targetMultiplier * 1.3).toFixed(1)}R Target)`,
            `🏦 <b>Week Start Anchor:</b> <code>$${res.balance.toFixed(2)} USD</code> (Risk: <b>$${res.riskUSD.toFixed(2)} USD</b> @ ${res.riskPercent.toFixed(1)}%)`
          ].join('\n'));
        }
      } else {
        const val = parseFloat(arg1);
        if (isNaN(val) || val <= 0) {
          await sendTelegramMessage(`⚠️ Invalid target amount. Example: <code>/target 300</code> or <code>/target 3w</code>`);
        } else {
          if (handlers.setDailyTarget) {
            const res = await handlers.setDailyTarget(val);
            if (res && res.alreadyHit) {
              await sendTelegramMessage(`🎯 <b>Daily Profit Target set to $${val.toFixed(2)} USD.</b>\n\n🚨 <b>Target already exceeded today (+$${res.todayNet.toFixed(2)} USD)!</b> Closed all active positions and locked in profits for the day.`);
            } else {
              await sendTelegramMessage(`🎯 <b>Daily Profit Target updated to:</b> <code>+$${val.toFixed(2)} USD</code>\nTrading will automatically lock when today's profit reaches this amount.`);
            }
          }
        }
      }
      break;
    }

    case '/maxloss':
    case '/losslimit': {
      if (!arg1) {
        const currentLoss = handlers.getDailyMaxLoss ? handlers.getDailyMaxLoss() : 0;
        await sendTelegramMessage(`🛡️ Current Daily Max Loss Floor: <b>${currentLoss > 0 ? `-$${currentLoss.toFixed(2)} USD` : 'Disabled (No Floor)'}</b>\n\nUsage: <code>/maxloss 2l</code>, <code>/maxloss 200</code>, or <code>/maxloss off</code>`);
        break;
      }

      if (arg1.toLowerCase() === 'off' || arg1 === '0') {
        if (handlers.setDailyMaxLoss) handlers.setDailyMaxLoss(0);
        await sendTelegramMessage(`🛡️ <b>Daily Max Loss Floor Disabled.</b> Bot will trade without a daily loss shutdown.`);
      } else if (arg1.toLowerCase().endsWith('l')) {
        const losses = parseFloat(arg1);
        if (isNaN(losses) || losses <= 0) {
          await sendTelegramMessage(`⚠️ Invalid loss floor multiplier. Example: <code>/maxloss 2l</code> or <code>/maxloss 3l</code>`);
        } else if (handlers.setAutoTargets && handlers.getAutoTargets) {
          const cur = handlers.getAutoTargets();
          const res = await handlers.setAutoTargets(cur.targetMultiplier, losses);
          await sendTelegramMessage([
            `🛡️ <b>Daily Max Loss Floor updated to:</b> <code>-$${res.dailyMaxLossUSD.toFixed(2)} USD</code> (${res.maxLossMultiplier} Losses • -${res.maxLossMultiplier.toFixed(1)}R Floor)`,
            `🏦 <b>Week Start Anchor:</b> <code>$${res.balance.toFixed(2)} USD</code> (Risk: <b>$${res.riskUSD.toFixed(2)} USD</b> @ ${res.riskPercent.toFixed(1)}%)`
          ].join('\n'));
        }
      } else {
        const val = parseFloat(arg1);
        if (isNaN(val) || val <= 0) {
          await sendTelegramMessage(`⚠️ Invalid loss amount. Example: <code>/maxloss 200</code> or <code>/maxloss 3l</code>`);
        } else {
          if (handlers.setDailyMaxLoss) {
            const res = await handlers.setDailyMaxLoss(val);
            if (res && res.alreadyHit) {
              await sendTelegramMessage(`🛡️ <b>Daily Max Loss Floor set to -$${val.toFixed(2)} USD.</b>\n\n🚨 <b>Floor already breached today (Net: -$${Math.abs(res.todayNet).toFixed(2)} USD)!</b> Closed all active positions and locked trading for the day to preserve capital.`);
            } else {
              await sendTelegramMessage(`🛡️ <b>Daily Max Loss Floor updated to:</b> <code>-$${val.toFixed(2)} USD</code>\nTrading will automatically lock if today's net realized loss reaches this amount below starting balance.`);
            }
          }
        }
      }
      break;
    }

    case '/autotarget':
    case '/autogoal':
    case '/targets': {
      if (!arg1) {
        if (handlers.getAutoTargets) {
          const res = handlers.getAutoTargets();
          await sendTelegramMessage([
            `🎯 <b>[MYTRADA AUTONOMOUS TARGET CONTROLLER]</b>`,
            `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
            `🏦 <b>Week Start Anchor:</b> <code>$${res.balance.toFixed(2)} USD</code>`,
            `🛡️ <b>Trade Risk:</b> <code>${res.riskPercent.toFixed(1)}% ($${res.riskUSD.toFixed(2)} USD / trade)</code>`,
            `🎯 <b>Daily Profit Target:</b> <code>+$${res.dailyTargetUSD.toFixed(2)} USD</code> (${res.targetMultiplier} Wins • +${(res.targetMultiplier * 1.3).toFixed(1)}R)`,
            `🛡️ <b>Daily Max Loss Floor:</b> <code>-$${res.dailyMaxLossUSD.toFixed(2)} USD</code> (${res.maxLossMultiplier} Losses • -${res.maxLossMultiplier.toFixed(1)}R)`,
            `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
            `💡 <b>Commands & Shortcuts:</b>`,
            `• <code>/autotarget 3</code> ➔ Set 3 wins target (+3.9R) & 3 losses floor (-3.0R)`,
            `• <code>/autotarget 5 3</code> ➔ Set 5 wins target (+6.5R) & 3 losses floor (-3.0R)`,
            `• <code>/autotarget 4 2</code> ➔ Set 4 wins target (+5.2R) & 2 losses floor (-2.0R)`,
            `• <code>/target 500</code> (or <code>/target 4w</code>) ➔ Custom target`,
            `• <code>/maxloss 300</code> (or <code>/maxloss 2l</code>) ➔ Custom floor`
          ].join('\n'));
        }
        break;
      }

      const wins = parseFloat(arg1);
      const losses = arg2 ? parseFloat(arg2) : wins;

      if (isNaN(wins) || wins <= 0 || isNaN(losses) || losses <= 0) {
        await sendTelegramMessage(`⚠️ Invalid target multipliers.\nExample: <code>/autotarget 5 3</code> (5 wins target, 3 losses floor) or <code>/autotarget 3</code>`);
        break;
      }

      if (handlers.setAutoTargets) {
        const res = await handlers.setAutoTargets(wins, losses);
        await sendTelegramMessage([
          `🎯 🟢 <b>[AUTONOMOUS TARGETS CONFIGURED]</b>`,
          `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
          `🏦 <b>Week Start Anchor:</b> <code>$${res.balance.toFixed(2)} USD</code> (Risk: <b>$${res.riskUSD.toFixed(2)} USD</b> @ ${res.riskPercent.toFixed(1)}%)`,
          `🎯 <b>Daily Profit Target:</b> <code>+$${res.dailyTargetUSD.toFixed(2)} USD</code> (${res.targetMultiplier} Wins • +${(res.targetMultiplier * 1.3).toFixed(1)}R)`,
          `🛡️ <b>Daily Max Loss Floor:</b> <code>-$${res.dailyMaxLossUSD.toFixed(2)} USD</code> (${res.maxLossMultiplier} Losses • -${res.maxLossMultiplier.toFixed(1)}R)`,
          `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
          `🚀 <i>Auto targets will recalculate every morning and every Sunday midnight weekly anchor automatically!</i>`
        ].join('\n'));
      }
      break;
    }

    case '/lock':
    case '/lockprofit': {
      const targetDesk = arg1 ? arg1.toLowerCase() : 'all';
      if (handlers.lockDailyProfit) {
        const res = await handlers.lockDailyProfit(targetDesk);
        const deskLabel = targetDesk.includes('5b') ? 'Strategy 5B Pro' : (targetDesk.includes('smc') || targetDesk.includes('sweep') || targetDesk.includes('6pro') ? 'Strategy SMC' : 'ALL ENGINES');
        await sendTelegramMessage([
          `🔒 <b>[MYTRADA DAILY PROFIT LOCK ACTIVATED — ${deskLabel.toUpperCase()}]</b>`,
          `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
          `💰 <b>Locked Realized Today:</b> <code>+$${res.todayNet.toFixed(2)} USD (${res.todayR >= 0 ? '+' : ''}${res.todayR.toFixed(1)}R)</code>`,
          `💵 <b>Account Equity:</b> <code>$${res.liveBalance.toFixed(2)} USD</code>`,
          `🛡️ <b>Status:</b> <b>NEW SIGNALS LOCKED FOR THE DAY (${deskLabel})</b>`,
          `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
          `⏳ <i>Bot will automatically reset and resume tomorrow at 12:00 AM UTC. Send /resume to unlock immediately.</i>`
        ].join('\n'));
      }
      break;
    }

    case '/resettoday':
    case '/reset':
    case '/cleanstart': {
      let targetBal = 5114.16;
      if (arg1) {
        const parsed = parseFloat(arg1);
        if (!isNaN(parsed) && parsed > 0) targetBal = parsed;
      }
      if (handlers.resetToday) {
        const res = handlers.resetToday(targetBal);
        await sendTelegramMessage([
          `🔄 🟢 <b>[MYTRADA TODAY'S SESSION FULLY RESET]</b>`,
          `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
          `💵 <b>Starting Balance:</b> <code>$${(res.startingBalance || targetBal).toFixed(2)} USD</code>`,
          `💰 <b>Current Balance:</b> <code>$${(res.startingBalance || targetBal).toFixed(2)} USD</code>`,
          `📊 <b>Today's Trades:</b> <code>0 Trades (All Today's Trades Cleared)</code>`,
          `• 🛡️ <b>Strategy 6:</b> 🔬 <b>PAPER FORWARD TEST</b> (Structural Sniper)`,
          `• 🚀 <b>Strategy 5B Pro:</b> 🔬 <b>PAPER FORWARD TEST</b> (Spike Exhaustion)`,
          `• 🔬 <b>Strategy SMC Sweep:</b> 🔬 <b>PAPER FORWARD TEST</b> (Liquidity Sweeps)`,
          `🧪 <i>Tri-Engine Sandbox Active ($0 Real Capital Risk).</i>`,
          `🎯 <b>Daily Profit Target:</b> <code>+$${(res.target || 300).toFixed(2)} USD</code>`,
          `🛡️ <b>Daily Max Loss Floor:</b> <code>-$${(res.maxLoss || 250).toFixed(2)} USD</code>`,
          `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
          `✨ <i>Circuit breakers, pair cooldowns, and quarantines reset. Bot is scanning fresh!</i>`
        ].join('\n'));
      } else {
        await sendTelegramMessage(`⚠️ Reset handler not available.`);
      }
      break;
    }

    case '/cooldown':
    case '/pause':
    case '/pauseall':
    case '/stop':
    case '/stopall':
    case '/halt': {
      const upperSym = arg1 ? arg1.toUpperCase() : '';
      if (config.SYMBOLS && config.SYMBOLS[upperSym]) {
        let minutes = 60;
        let target = 'live';

        if (arg2) {
          const parsedMins = parseInt(arg2, 10);
          if (!isNaN(parsedMins) && parsedMins > 0) {
            minutes = parsedMins;
            if (arg3) target = arg3.toLowerCase();
          } else {
            target = arg2.toLowerCase();
            if (arg3) {
              const parsedMins3 = parseInt(arg3, 10);
              if (!isNaN(parsedMins3) && parsedMins3 > 0) minutes = parsedMins3;
            }
          }
        }

        if (handlers.pauseSymbol) {
          const res = handlers.pauseSymbol(upperSym, minutes, target);
          if (res.success) {
            const offsetHours = (config.TIMEZONE_OFFSET_HOURS !== undefined) ? config.TIMEZONE_OFFSET_HOURS : 1;
            const localDate = new Date(res.until + (offsetHours * 3600000));
            const localTimeStr = localDate.toISOString().slice(11, 19);
            const utcTimeStr = new Date(res.until).toISOString().slice(11, 19);
            const targetBadge = res.target === 'paper' ? '🔬 5B Paper Sandbox' : (res.target === 'both' ? '⚡ Dual Engine (Live & Paper)' : '👑 Strategy 6 Pro Live');
            await sendTelegramMessage([
              `⏳ 🛡️ <b>[PAIR COOLDOWN ACTIVATED: ${upperSym}]</b>`,
              `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
              `<b>Asset:</b> <code>${upperSym}</code> (${res.name || upperSym})`,
              `<b>Engine:</b> ${targetBadge}`,
              `<b>Duration:</b> <code>${res.minutes} minutes</code> (in ${res.minutes}m)`,
              `<b>Resume Time:</b> <code>${localTimeStr} Local / ${utcTimeStr} UTC</code>`,
              `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
              `<i>Pair paused from new setups until cooldown completes. Send <code>/resume ${upperSym}</code> to override anytime.</i>`
            ].join('\n'));
          } else {
            await sendTelegramMessage(`⚠️ ${res.error || 'Failed to pause symbol.'}`);
          }
        }
        break;
      }

      const pTarget = (command === '/stopall' || command === '/pauseall' || command === '/halt') ? 'all' : (arg1 ? arg1.toLowerCase() : 'all');
      if (pTarget.includes('gold') || pTarget.includes('xau')) {
        const gState = getGoldState();
        gState.isPaused = true;
        setGoldState(gState);
        await sendTelegramMessage(`⏸️ <b>[GOLD FLASH SCALPER PAUSED]</b>\nGold M1 daemon paused. Boom & Crash scanners remain active.`);
      } else if (pTarget.includes('5b')) {
        if (handlers.pauseStrategy) handlers.pauseStrategy('5b');
        await sendTelegramMessage(`⏸️ <b>[STRATEGY 5B PRO PAUSED]</b>\nStrategy 5B Pro signal engine paused. Strategy SMC remains active.`);
      } else if (pTarget.includes('smc') || pTarget.includes('sweep') || pTarget.includes('6pro') || pTarget.includes('6')) {
        if (handlers.pauseStrategy) handlers.pauseStrategy('6pro');
        await sendTelegramMessage(`⏸️ <b>[STRATEGY SMC PAUSED]</b>\nStrategy SMC signal engine paused. Strategy 5B Pro remains active.`);
      } else {
        const gState = getGoldState();
        gState.isPaused = true;
        setGoldState(gState);
        if (handlers.pauseBot) handlers.pauseBot();
        await sendTelegramMessage([
          `🛑 <b>[MYTRADA COMPLETE STOP — ALL ENGINES HALTED]</b>`,
          `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
          `• <b>Strategy 5B Pro:</b> ⏸️ HALTED (Live & Paper)`,
          `• <b>Strategy SMC:</b> ⏸️ HALTED (Live & Paper)`,
          `• <b>Gold Flash Scalper:</b> ⏸️ HALTED (M1 Daemon)`,
          `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
          `🔒 <b>All scanning stopped.</b> Zero new trades will be taken across all modes.`,
          `🛡️ Existing open positions continue to be monitored until TP/SL.`,
          `▶️ Send <code>/resume</code> or <code>/resumeall</code> to restart all scanners.`
        ].join('\n'));
      }
      break;
    }

    case '/resume':
    case '/resumeall':
    case '/startall':
    case '/unpause': {
      const upperSym = arg1 ? arg1.toUpperCase() : '';
      if (config.SYMBOLS && config.SYMBOLS[upperSym]) {
        if (handlers.resumeSymbol) {
          const target = arg2 ? arg2.toLowerCase() : 'all';
          const res = handlers.resumeSymbol(upperSym, target);
          if (res.success) {
            const targetBadge = target === 'paper' ? ' (5B Paper)' : (target === 'live' || target === '6pro' ? ' (Strategy SMC Live)' : '');
            await sendTelegramMessage([
              `▶️ 🟢 <b>[PAIR UNLOCKED: ${upperSym}${targetBadge}]</b>`,
              `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
              `<b>Asset:</b> <code>${upperSym}</code> (${res.name || upperSym})`,
              `<b>Status:</b> Lockout & circuit breaker cleared.`,
              `🚀 <b>${upperSym}</b> is now actively scanning for high-conviction setups.`
            ].join('\n'));
          } else {
            await sendTelegramMessage(`⚠️ ${res.error || 'Failed to resume symbol.'}`);
          }
        }
        break;
      }

      const rTarget = (command === '/resumeall' || command === '/startall') ? 'all' : (arg1 ? arg1.toLowerCase() : 'all');
      if (rTarget.includes('gold') || rTarget.includes('xau')) {
        const gState = getGoldState();
        gState.isPaused = false;
        setGoldState(gState);
        await sendTelegramMessage(`▶️ <b>[GOLD FLASH SCALPER RESUMED]</b>\nGold M1 daemon is now actively scanning.`);
      } else if (rTarget.includes('5b')) {
        if (handlers.resumeStrategy) handlers.resumeStrategy('5b');
        await sendTelegramMessage(`▶️ <b>[STRATEGY 5B PRO RESUMED]</b>\nStrategy 5B Pro is now actively scanning.`);
      } else if (rTarget.includes('smc') || rTarget.includes('sweep') || rTarget.includes('6pro') || rTarget.includes('6')) {
        if (handlers.resumeStrategy) handlers.resumeStrategy('6pro');
        await sendTelegramMessage(`▶️ <b>[STRATEGY SMC RESUMED]</b>\nStrategy SMC is now actively scanning.`);
      } else {
        const gState = getGoldState();
        gState.isPaused = false;
        setGoldState(gState);
        if (handlers.resumeBot) {
          const res = handlers.resumeBot();
          await sendTelegramMessage([
            `▶️ 🟢 <b>[MYTRADA ALL ENGINES RESUMED]</b>`,
            `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
            `• <b>Strategy 5B Pro:</b> 🟢 ACTIVE & SCANNING`,
            `• <b>Strategy SMC:</b> 🟢 ACTIVE & SCANNING`,
            `• <b>Gold Flash Scalper:</b> 🟢 ACTIVE & SCANNING`,
            `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
            `🚀 Actively scanning <b>${res.symbolsCount} Elite Pairs</b> across all strategies.`
          ].join('\n'));
        }
      }
      break;
    }

    case '/risk': {
      const pct = parseFloat(arg1);
      if (isNaN(pct) || pct <= 0 || pct > 10) {
        await sendTelegramMessage(`⚠️ Invalid risk percentage (Allowed: 0.5% – 10.0%). Example: <code>/risk 3.0</code>`);
      } else {
        if (handlers.setRiskPercent) {
          const res = handlers.setRiskPercent(pct);
          await sendTelegramMessage([
            `🛡️ <b>Trade Risk Percentage updated to:</b> <code>${pct.toFixed(1)}%</code>`,
            `🏦 <b>Week Start Anchor:</b> <code>$${res.balance.toFixed(2)} USD</code> (Risk: <b>$${res.riskUSD.toFixed(2)} USD</b> / trade)`,
            `🎯 <b>Daily Profit Target auto-updated to:</b> <code>+$${res.dailyTargetUSD.toFixed(2)} USD</code> (${res.targetMultiplier} Wins • +${(res.targetMultiplier * 1.3).toFixed(1)}R Target)`,
            `🛡️ <b>Daily Max Loss Floor auto-updated to:</b> <code>-$${res.dailyMaxLossUSD.toFixed(2)} USD</code> (${res.maxLossMultiplier} Losses • -${res.maxLossMultiplier.toFixed(1)}R Floor)`,
            `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
            `💡 <i>Risk & targets are anchored to start-of-week equity ($${res.balance.toFixed(2)} USD) and will re-anchor next Sunday.</i>`
          ].join('\n'));
        }
      }
      break;
    }

    case '/cooldown': {
      if (!arg1) {
        await sendTelegramMessage(`⚠️ Please specify symbol. Example: <code>/cooldown BOOM300N 60</code>`);
        break;
      }
      const sym = arg1.toUpperCase();
      const mins = parseInt(arg2) || 45;
      if (handlers.setSymbolCooldown) {
        handlers.setSymbolCooldown(sym, mins);
        await sendTelegramMessage(`🛡️ <b>Manual Cooldown:</b> <code>${sym}</code> paused for <b>${mins} minutes</b>.`);
      }
      break;
    }

    case '/close': {
      if (!arg1) {
        await sendTelegramMessage(`⚠️ Please specify which pair to close, or send <code>/closeall</code>.\nExample: <code>/close CRASH1000</code>`);
        break;
      }
      const targetSym = arg1.toUpperCase();
      if (targetSym === 'ALL') {
        if (handlers.closeAllTrades) {
          const res = await handlers.closeAllTrades();
          await sendTelegramMessage(res.message);
        }
      } else {
        if (handlers.closeTrade) {
          const res = await handlers.closeTrade(targetSym);
          await sendTelegramMessage(res.message);
        }
      }
      break;
    }

    case '/closeall': {
      if (handlers.closeAllTrades) {
        const res = await handlers.closeAllTrades();
        await sendTelegramMessage(res.message);
      }
      break;
    }

    case '/be':
    case '/breakeven': {
      if (handlers.moveToBreakeven) {
        const count = handlers.moveToBreakeven();
        await sendTelegramMessage(`🛡️ <b>Breakeven Guard:</b> Moved Stop Loss to entry price for <b>${count} active position(s)</b>.`);
      }
      break;
    }

    case '/health':
    case '/scorecard': {
      if (handlers.getHealth) {
        const healthHtml = await handlers.getHealth();
        await sendTelegramMessage(healthHtml);
      }
      break;
    }

    case '/quarantine':
    case '/isolate': {
      if (!arg1) {
        await sendTelegramMessage(`⚠️ Please specify symbol. Example: <code>/quarantine BOOM300N [5b|smc]</code>`);
        break;
      }
      const sym = arg1.toUpperCase();
      let stratTarget = 'ALL';
      let reason = 'Manual quarantine via Telegram';
      if (arg2) {
        const a2 = arg2.toLowerCase();
        if (a2 === '5b' || a2 === 'smc' || a2 === 'sweep' || a2 === 'all') {
          stratTarget = a2;
          if (args[3]) reason = args.slice(3).join(' ');
        } else {
          reason = args.slice(2).join(' ');
        }
      }
      if (handlers.quarantinePair) {
        const res = handlers.quarantinePair(sym, reason, stratTarget);
        if (res && res.success) {
          const stratLabel = stratTarget === '5b' ? 'Strategy 5B Pro' : (stratTarget === 'smc' || stratTarget === 'sweep' ? 'Strategy SMC' : 'Both Engines');
          if (sym === 'ALL') {
            const listStr = (res.symbols || []).join(', ');
            await sendTelegramMessage(`🚨 <b>[FRESH START QUARANTINE — ${stratLabel.toUpperCase()}]</b>\nAll <b>${(res.symbols || []).length} core pairs</b> placed into <b>Paper Test Mode ($0 Real Risk)</b>:\n<code>${listStr}</code>\n\n🔬 <i>Incubator pairs (150N) remain untouched in Incubator. Each pair must score 2 consecutive paper wins on distinct setups to graduate to Live.</i>\nReason: <i>${reason}</i>`);
          } else {
            await sendTelegramMessage(`🚨 <b>[PAIR QUARANTINED — ${stratLabel.toUpperCase()}]</b>\n<code>${sym}</code> demoted to <b>Paper Test Mode ($0 Real Risk) for ${stratLabel}</b>.\nReason: <i>${reason}</i>`);
          }
        } else {
          await sendTelegramMessage(`⚠️ Error quarantining pair: ${res ? res.error : 'Unknown'}`);
        }
      }
      break;
    }

    case '/unquarantine':
    case '/restore': {
      if (!arg1) {
        await sendTelegramMessage(`⚠️ Please specify symbol. Example: <code>/unquarantine BOOM300N [5b|smc]</code>`);
        break;
      }
      const sym = arg1.toUpperCase();
      const stratTarget = arg2 ? arg2.toLowerCase() : 'all';
      if (handlers.unquarantinePair) {
        const res = handlers.unquarantinePair(sym, stratTarget);
        if (res && res.success) {
          const stratLabel = stratTarget === '5b' ? 'Strategy 5B Pro' : (stratTarget === 'smc' || stratTarget === 'sweep' ? 'Strategy SMC' : 'Both Engines');
          if (sym === 'ALL') {
            const listStr = (res.symbols || []).join(', ');
            await sendTelegramMessage(`🏆 🟢 <b>[ALL CORE PAIRS RESTORED TO LIVE — ${stratLabel.toUpperCase()}]</b>\nRestored <b>${(res.symbols || []).length} pairs</b>: <code>${listStr}</code>\nConsecutive loss counters reset.`);
          } else {
            await sendTelegramMessage(`🏆 🟢 <b>[PAIR RESTORED TO LIVE — ${stratLabel.toUpperCase()}]</b>\n<code>${sym}</code> is now restored to <b>Live Real Trading for ${stratLabel}</b>! Consecutive loss counters reset.`);
          }
        } else {
          await sendTelegramMessage(`⚠️ Error restoring pair: ${res ? res.error : 'Unknown'}`);
        }
      }
      break;
    }

    case '/promote':
    case '/graduate': {
      if (!arg1) {
        await sendTelegramMessage(`⚠️ Please specify symbol. Example: <code>/promote CRASH150N</code>`);
        break;
      }
      const sym = arg1.toUpperCase();
      if (handlers.promotePair) {
        const res = handlers.promotePair(sym);
        if (res && res.success) {
          await sendTelegramMessage([
            `🎓 🟢 <b>[PAIR OFFICIALLY PROMOTED TO LIVE TRADING]</b>`,
            `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
            `<b>Asset:</b> <code>${sym}</code> (${res.name || sym})`,
            `<b>Status:</b> <b>GRADUATED FROM INCUBATION</b>`,
            `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
            `🛡️ <b>Live Safety Net:</b> If this pair takes 2 consecutive losses on its live run, it will automatically demote back to Incubation Sandbox.`,
            `🚀 <i>Pair will now execute signals with Real Live Capital.</i>`
          ].join('\n'));
        } else {
          await sendTelegramMessage(`⚠️ Error promoting pair: ${res ? res.error : 'Unknown'}`);
        }
      }
      break;
    }

    case '/demote': {
      if (!arg1) {
        await sendTelegramMessage(`⚠️ Please specify symbol. Example: <code>/demote CRASH150N</code>`);
        break;
      }
      const sym = arg1.toUpperCase();
      const reason = arg2 ? args.slice(2).join(' ') : 'Manual demotion via Telegram';
      if (handlers.demotePair) {
        const res = handlers.demotePair(sym, reason);
        if (res && res.success) {
          await sendTelegramMessage([
            `🔬 🟡 <b>[PAIR DEMOTED TO INCUBATION SANDBOX]</b>`,
            `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
            `<b>Asset:</b> <code>${sym}</code> (${res.name || sym})`,
            `<b>Status:</b> <b>MONITOR-ONLY PAPER FORWARD TEST ($0 RISK)</b>`,
            `<code>━━━━━━━━━━━━━━━━━━━━━━━━━━</code>`,
            `Reason: <i>${reason}</i>`
          ].join('\n'));
        } else {
          await sendTelegramMessage(`⚠️ Error demoting pair: ${res ? res.error : 'Unknown'}`);
        }
      }
      break;
    }

    default: {
      if (rawText.startsWith('/')) {
        await sendTelegramMessage(`❓ Unknown command: <code>${command}</code>\nSend <code>/help</code> for available commands.`);
      }
    }
  }
}

module.exports = {
  sendTelegramMessage,
  sendTelegramDocument,
  startTelegramListener
};
