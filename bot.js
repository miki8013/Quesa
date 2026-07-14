require('dotenv').config();
const { Telegraf, Markup } = require('telegraf');
const express = require('express');
const fs = require('fs');
const path = require('path');

// ─── Startup validation ────────────────────────────────────────────────────────
const BOT_TOKEN = process.env.BOT_TOKEN;
if (!BOT_TOKEN) {
  console.error('ERROR: BOT_TOKEN is missing. Set it in your .env file.');
  process.exit(1);
}

// ─── Support contact ──────────────────────────────────────────────────────────
// Parse support links from environment (comma-separated, e.g. "@support1,@support2,@support3")
const parseSupportLinks = () => {
  const linksStr = process.env.SUPPORT_LINKS || '';
  if (!linksStr.trim()) return [];
  return linksStr.split(',').map(link => link.trim()).filter(link => link.length > 0);
};

const supportLinks = parseSupportLinks();

// ─── Load balancer for distributing customers across support links ────────────
let linkBalanceIndex = 0;
function getNextSupportLink() {
  if (supportLinks.length === 0) return null;
  const link = supportLinks[linkBalanceIndex % supportLinks.length];
  linkBalanceIndex++;
  return link;
}

const SUPPORT = {
  email: process.env.SUPPORT_EMAIL || 'support@quesanbot.com',
  phone: process.env.SUPPORT_PHONE || '+251900000000',
  hours: process.env.SUPPORT_HOURS || 'Monday–Saturday, 9 AM – 6 PM',
  // The Telegram user ID or @username that receives escalation tickets.
  // Numeric chat ID is most reliable — get yours by messaging @userinfobot.
  // Can also be a group/channel ID (use a negative number for groups).
  adminChatId: process.env.SUPPORT_CHAT_ID || '',
  links: supportLinks, // array of support links
  getNextLink: getNextSupportLink, // function to get next link in round-robin fashion
};

// ─── Ticket counter (in-memory; resets on restart — fine for small scale) ─────
let ticketCounter = 1000;
function nextTicketId() {
  return `PHR-${++ticketCounter}`;
}

// ─── FAQ loader ────────────────────────────────────────────────────────────────
const faqsPath = path.join(__dirname, 'faqs.json');
function loadFaqs() {
  try { return JSON.parse(fs.readFileSync(faqsPath, 'utf8')); }
  catch (e) { console.error('Failed to load faqs.json:', e.message); return []; }
}

// ─── Typo-tolerant text normaliser ───────────────────────────────────────────
// Lowercases, strips punctuation, collapses whitespace so "CANT LOGIN!!" matches
function normalise(text) {
  return text.toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

// ─── Levenshtein distance (for fuzzy single-word matching) ────────────────────
function levenshtein(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, (_, i) =>
    Array.from({ length: n + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0))
  );
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++)
      dp[i][j] = a[i-1] === b[j-1] ? dp[i-1][j-1]
        : 1 + Math.min(dp[i-1][j], dp[i][j-1], dp[i-1][j-1]);
  return dp[m][n];
}

// Returns true if any word in `text` is within edit distance 1 of `keyword`
// (only applies to keywords >= 5 chars to avoid false positives)
function fuzzyWordMatch(text, keyword) {
  if (keyword.length < 5) return text.includes(keyword);
  return text.split(' ').some(w => w.length >= keyword.length - 1 && levenshtein(w, keyword) <= 1);
}

// ─── FAQ matching (exact + fuzzy, scored by keyword length) ──────────────────
function findAnswer(userText) {
  const faqs = loadFaqs();
  const text = normalise(userText);
  let bestMatch = null, bestScore = 0;

  for (const faq of faqs) {
    let score = 0;
    for (const keyword of faq.keywords) {
      const kw = normalise(keyword);
      if (text.includes(kw)) score += kw.length * 2;        // exact match — double weight
      else if (fuzzyWordMatch(text, kw)) score += kw.length; // fuzzy match — normal weight
    }
    if (score > bestScore) { bestScore = score; bestMatch = faq; }
  }
  return bestScore > 0 ? bestMatch : null;
}

// ─── Top-N matches (for "did you mean?" when confidence is low) ───────────────
function findTopMatches(userText, n = 3) {
  const faqs = loadFaqs();
  const text = normalise(userText);
  const scored = faqs.map(faq => {
    let score = 0;
    for (const kw of faq.keywords) {
      const k = normalise(kw);
      if (text.includes(k)) score += k.length * 2;
      else if (fuzzyWordMatch(text, k)) score += k.length;
    }
    return { faq, score };
  }).filter(x => x.score > 0).sort((a, b) => b.score - a.score);
  return scored.slice(0, n).map(x => x.faq);
}

// ─── Escalation triggers ──────────────────────────────────────────────────────
const ESCALATION_KEYWORDS = [
  'refund','chargeback','charge back','wrong charge','overcharged','double charged',
  'never received','not delivered','missing order','lost order',
  'account suspended','account banned','suspended','why banned',
  'speak to a person','speak to human','real agent','real support','live agent',
  'talk to someone','want a human','need human','agent please',
  'drug interaction','is it safe to take','medical advice',
  'consultation ban','appeal ban',
  'charged but no order','paid but no order','money taken',
  'fraud','scam','file complaint',
];

function needsEscalation(text) {
  const t = normalise(text);
  return ESCALATION_KEYWORDS.some(k => t.includes(normalise(k)));
}

// ─── Conversation state machine ───────────────────────────────────────────────
// Each user gets a session object that tracks:
//   flow:        active guided flow name (null = idle)
//   step:        step index within that flow
//   topic:       last answered topic category
//   history:     last 5 messages for context awareness
//   retries:     consecutive "no match" count — triggers escalation offer at 2
//   escalation:  { stage, name, phone, issue, ticketId } — active ticket collection
const sessions = new Map();

function getSession(userId) {
  if (!sessions.has(userId)) {
    sessions.set(userId, {
      flow: null, step: 0, topic: null,
      history: [], retries: 0,
      escalation: null,
    });
  }
  return sessions.get(userId);
}

function resetFlow(userId) {
  const s = getSession(userId);
  s.flow = null;
  s.step = 0;
  s.escalation = null;
}

function pushHistory(userId, msg) {
  const s = getSession(userId);
  s.history.push(msg);
  if (s.history.length > 5) s.history.shift();
}

// ─── Guided flows ─────────────────────────────────────────────────────────────
// Each flow is an array of steps. Each step has:
//   message:  what the bot says
//   keyboard: optional inline buttons [ [{ text, data }] ]
//   end:      if true, the flow ends after this step
const FLOWS = {

  otp_not_received: [
    { message: "Let's fix your OTP. First — did you enter your phone number in Ethiopian format? (Example: 0911223344 or +251911223344)" },
    { message: "Good. Have you waited at least 60 seconds since you requested the code?",
      keyboard: [[{ text: "Yes, I waited", data: "otp_waited" }, { text: "No, let me wait", data: "otp_wait_now" }]] },
    { message: "Try tapping \"Resend code\" now. If it still doesn't arrive, you can also get it through the Telegram bot 👉 @VerificationCodes — just open that bot and it will send your code there instead of SMS. Did that work?",
      keyboard: [[{ text: "✅ Yes, got the code!", data: "otp_resolved" }, { text: "❌ Still not getting it", data: "otp_escalate" }]] },
  ],

  cant_login: [
    { message: "Let's get you back in. Are you seeing a specific error message?",
      keyboard: [[{ text: "Invalid phone or password", data: "login_wrong_creds" }],
                 [{ text: "Account not found", data: "login_not_found" }],
                 [{ text: "Too many attempts / locked", data: "login_locked" }],
                 [{ text: "Some other error", data: "login_other" }]] },
  ],

  payment_pending: [
    { message: "Your order is still showing Pending — let's work through this. Which payment method did you use?",
      keyboard: [[{ text: "Chapa (online)", data: "pend_chapa" }],
                 [{ text: "Bank transfer", data: "pend_bank" }],
                 [{ text: "Cash on delivery", data: "pend_cod" }]] },
  ],

  order_not_received: [
    { message: "I'm really sorry to hear that. What does the app show as your order status right now?",
      keyboard: [[{ text: "Delivered", data: "onr_delivered" }],
                 [{ text: "Delivering", data: "onr_delivering" }],
                 [{ text: "Pending / Paid", data: "onr_pending" }]] },
  ],

  cancel_order: [
    { message: "To cancel, your order must still be in Pending status. What status is it showing?",
      keyboard: [[{ text: "Pending ✅", data: "cancel_pending" }],
                 [{ text: "Paid or Delivering ❌", data: "cancel_paid" }],
                 [{ text: "I don't know", data: "cancel_unknown" }]] },
  ],

  track_order: [
    { message: "To track your order:\n\n1. Open the QuesanBot app\n2. Tap *Orders* in the bottom bar\n3. Tap on your order\n\nThe status updates in real-time. Here's what each status means:\n\n⏳ *Pending* — placed, awaiting confirmation\n✅ *Paid* — being prepared\n🚚 *Delivering* — on its way\n📦 *Delivered* — arrived\n\nIs your order moving the way you expect?",
      keyboard: [[{ text: "✅ Yes, all good", data: "track_ok" }],
                 [{ text: "❌ It's been stuck a long time", data: "track_stuck" }],
                 [{ text: "🚨 Shows Delivered but I didn't get it", data: "onr_delivered" }]],
      end: false },
  ],

  set_location: [
    { message: "Setting your delivery location — you have 3 options:\n\n📍 *Use current location* — tap this to auto-detect your GPS\n🔁 *Use last saved* — reuses your previous order address\n🗺️ *Pick on map* — tap any spot on the Google Maps to pin it\n\nWhich option are you having trouble with?",
      keyboard: [[{ text: "GPS not working", data: "loc_gps" }],
                 [{ text: "Map won't load", data: "loc_map" }],
                 [{ text: "Just want to know how", data: "loc_howto" }]] },
  ],

  receipt_upload: [
    { message: "For bank transfer receipt uploads:\n\n✅ Accepted formats: JPG, PNG, WEBP\n✅ Max size: 5MB\n✅ Make sure the photo is clear and all text is readable\n\nAre you getting an error when uploading?",
      keyboard: [[{ text: "Yes, it shows an error", data: "receipt_error" }],
                 [{ text: "It uploads but order stays Pending", data: "receipt_pending" }],
                 [{ text: "I don't know how to upload", data: "receipt_howto" }]] },
  ],
};

// ─── Callback action responses (button presses inside flows) ──────────────────
const CALLBACK_RESPONSES = {
  // OTP flow
  otp_waited:    { reply: null, nextStep: true },   // advance flow
  otp_wait_now:  { reply: "No problem — wait 60 seconds, then tap Resend Code. I'll be right here when you're ready. 👍", end: true },
  otp_resolved:  { reply: "Awesome! 🎉 You're all set. Go ahead and complete your registration. Let me know if anything else comes up!", end: true },
  otp_escalate:  { reply: null, escalate: true },

  // Login flow
  login_wrong_creds: { reply: "Double-check your phone number is in Ethiopian format (e.g. 0911223344) and that the password is correct. If you've forgotten it, tap *Forgot password?* on the login screen to reset it via OTP.", end: true },
  login_not_found:   { reply: "If it says \"Account not found\", you likely haven't registered yet on this phone number. Tap *Sign up* to create a new account — it only takes a minute.", end: true },
  login_locked:      { reply: "Too many failed attempts temporarily locks the account. Wait 5–10 minutes and try again. If it's been longer than that, contact our support team.", end: true },
  login_other:       { reply: null, escalate: true },

  // Payment pending flow
  pend_chapa: { reply: "With Chapa, payment confirmation is usually automatic within 1–2 minutes after you complete it in the browser. If it's been more than 15 minutes and your order still shows Pending, that needs manual investigation. I'll connect you with our support team.", escalate: true },
  pend_bank:  { reply: "Bank transfers are manually verified by our team, so it can take a bit longer. Make sure you've uploaded a clear photo of your receipt. If you've done that and it's been over a few hours, contact support with your Order ID.", escalate: true },
  pend_cod:   { reply: "Cash on delivery orders usually don't show as Paid until the delivery is confirmed. Your order should move to *Delivering* once it's dispatched — no upfront payment needed. Does that make sense?", end: true },

  // Order not received flow
  onr_delivered: { reply: "If your order shows Delivered but you haven't received it, that's a serious issue we need to resolve right away. Please contact our support team with your Order ID and we'll investigate immediately.", escalate: true },
  onr_delivering: { reply: "Your order is on its way! 🚚 Delivery times vary by location. If it's been unusually long, contact our support team with your Order ID and we'll check in with the delivery team.", escalate: true },
  onr_pending:    { reply: "If your order is Pending or Paid and you haven't received it yet — that's normal, it just hasn't been dispatched yet. You'll get a notification when it moves to Delivering. Is there anything else?", end: true },

  // Cancel flow
  cancel_pending: { reply: "Great — since it's Pending, you can cancel it directly:\n\n1. Open the app → *Orders*\n2. Tap on the order\n3. Tap *Cancel Order*\n4. Confirm\n\nThe cancellation is immediate. Did that work?", end: true },
  cancel_paid:    { reply: "Unfortunately, once an order is Paid or Delivering it can't be cancelled through the app. You'll need to contact our support team directly and they'll do their best to help.", escalate: true },
  cancel_unknown: { reply: "Go to *Orders* in the app and check the status label on your order. If it says Pending, you can cancel it in Order Details. If it's Paid or Delivering, you'll need to contact support.", end: true },

  // Track flow
  track_ok:    { reply: "Perfect! 🎉 Glad it's all sorted. Anything else I can help with?", end: true },
  track_stuck: { reply: "If your order has been in the same status for an unusually long time without moving, our support team can look into it for you.", escalate: true },

  // Location flow
  loc_gps:   { reply: "If GPS is timing out:\n• Make sure location permission is enabled for QuesanBot in your phone Settings\n• Try moving to an open area for a better signal\n• Or just pick your location manually on the map instead — tap the map icon and pin your address.", end: true },
  loc_map:   { reply: "If the map won't load:\n• Check your internet connection\n• Make sure location permission is enabled\n• Try closing and reopening the app\nIf it still won't load, try the 'Use my last saved location' option instead.", end: true },
  loc_howto: { reply: "On the checkout screen, tap the location field. You'll see three options — GPS (auto), last saved, or pick on map. Tap the map option, search for your area or scroll to your spot, then tap to drop a pin. Tap Confirm when done.", end: true },

  // Receipt upload flow
  receipt_error:   { reply: "Make sure your file is JPG, PNG, or WEBP and under 5MB. Take a fresh photo in good lighting so all text is clear. If the error persists after that, contact support and we'll help you submit it another way.", end: true },
  receipt_pending: { reply: "After uploading your receipt, our team manually verifies it — this can take a few hours during busy times. If it's been more than 24 hours and your order is still Pending, contact support with your Order ID.", escalate: true },
  receipt_howto:   { reply: "After selecting Bank Transfer at checkout:\n1. Transfer the amount to the account shown in the app\n2. Take a photo of your bank confirmation/receipt\n3. Tap the upload button and select that photo\n4. Submit your order\n\nOur team will verify it and approve your order.", end: true },
};

// ─── Intent → flow mapping ────────────────────────────────────────────────────
// When the bot detects these intents it starts a guided flow instead of static FAQ
const INTENT_FLOWS = [
  { patterns: ['not receive', 'didn\'t receive', 'no code', 'code not', 'otp not', 'verification code', 'resend code'], flow: 'otp_not_received' },
  { patterns: ['can\'t log', 'cannot log', 'can\'t sign', 'login problem', 'login issue', 'wrong password', 'account not found', 'can\'t login'], flow: 'cant_login' },
  { patterns: ['payment pending', 'still pending', 'order pending', 'payment not confirmed', 'paid but', 'payment stuck'], flow: 'payment_pending' },
  { patterns: ['never got order', 'didn\'t receive order', 'order not arrived', 'not receive my order', 'where is my order'], flow: 'order_not_received' },
  { patterns: ['cancel order', 'how to cancel', 'undo order', 'want to cancel'], flow: 'cancel_order' },
  { patterns: ['track order', 'where is my', 'track my order', 'order status', 'how to track'], flow: 'track_order' },
  { patterns: ['set location', 'delivery location', 'gps not', 'map not', 'location problem', 'set my address'], flow: 'set_location' },
  { patterns: ['upload receipt', 'receipt upload', 'receipt failed', 'bank receipt', 'receipt error'], flow: 'receipt_upload' },
];

function detectFlow(text) {
  const t = normalise(text);
  for (const { patterns, flow } of INTENT_FLOWS) {
    if (patterns.some(p => t.includes(normalise(p)))) return flow;
  }
  return null;
}

// ─── Build inline keyboard from flow step ─────────────────────────────────────
function buildKeyboard(buttons) {
  if (!buttons) return undefined;
  return Markup.inlineKeyboard(
    buttons.map(row => row.map(btn => Markup.button.callback(btn.text, btn.data)))
  );
}

// ─── Send a flow step ─────────────────────────────────────────────────────────
async function sendFlowStep(ctx, flowName, stepIndex) {
  const flow = FLOWS[flowName];
  if (!flow || stepIndex >= flow.length) { resetFlow(ctx.from.id); return; }
  const step = flow[stepIndex];
  const kb = buildKeyboard(step.keyboard);
  const opts = { parse_mode: 'Markdown', ...(kb ? kb : {}) };
  await ctx.reply(step.message, opts);
}

// ─── Escalation: start ticket collection ─────────────────────────────────────
// Instead of just showing contact info, we collect the user's details and
// fire a formatted ticket to the support Telegram account automatically.
async function startEscalation(ctx, triggerContext = '') {
  const userId = ctx.from.id;
  const session = getSession(userId);
  resetFlow(userId);

  session.escalation = {
    stage: 'name',       // stages: name → phone → issue → confirm → done
    name: '',
    phone: '',
    issue: triggerContext, // pre-fill with whatever led to escalation
    ticketId: nextTicketId(),
    fromUsername: ctx.from.username ? `@${ctx.from.username}` : '(no username)',
    fromId: userId,
  };

  await ctx.reply(
    "I'll create a support ticket and send it straight to our team right now. They'll follow up with you directly.\n\n" +
    "Just need a couple of details first. What's your *full name*?",
    { parse_mode: 'Markdown' }
  );
}

// ─── Send the completed ticket to the support Telegram account ────────────────
async function sendTicketToSupport(bot, session, ctx) {
  const e = session.escalation;
  const timestamp = new Date().toLocaleString('en-ET', {
    timeZone: 'Africa/Addis_Ababa',
    dateStyle: 'medium',
    timeStyle: 'short',
  });

  // Get next support link for load balancing
  const assignedLink = SUPPORT.getNextLink();
  
  console.log(`[DEBUG] Sending ticket ${e.ticketId} - Assigned link: ${assignedLink}`);

  // Helper to escape Markdown special characters
  const escapeMd = (text) => {
    if (!text) return '';
    return text
      .replace(/\\/g, '\\\\')
      .replace(/\*/g, '\\*')
      .replace(/_/g, '\\_')
      .replace(/\[/g, '\\[')
      .replace(/\]/g, '\\]')
      .replace(/`/g, '\\`')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)')
      .replace(/~/g, '\\~')
      .replace(/>/g, '\\>')
      .replace(/#/g, '\\#')
      .replace(/\+/g, '\\+')
      .replace(/\-/g, '\\-')
      .replace(/=/g, '\\=')
      .replace(/\|/g, '\\|')
      .replace(/\{/g, '\\{')
      .replace(/\}/g, '\\}')
      .replace(/\./g, '\\.')
      .replace(/!/g, '\\!');
  };

  const card =
    `🎫 *NEW SUPPORT TICKET*\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `🔖 *Ticket ID:* \`${e.ticketId}\`\n` +
    `📅 *Time:* ${timestamp}\n` +
    (assignedLink ? `👤 *Assigned to:* ${assignedLink}\n` : '') +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `👤 *Name:* ${escapeMd(e.name)}\n` +
    `📞 *Phone:* ${escapeMd(e.phone)}\n` +
    `🆔 *Telegram:* ${escapeMd(e.fromUsername)} (ID: \`${e.fromId}\`)\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `📝 *Issue:*\n${escapeMd(e.issue)}\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `_Reply to this ticket by messaging the customer directly on Telegram._`;

  // If no support links configured, fail gracefully
  if (!assignedLink) {
    console.warn(`[TICKET ${e.ticketId}] No support links configured — ticket not forwarded.`);
    return false;
  }

  try {
    console.log(`[DEBUG] Sending ticket to support agent ${assignedLink}`);
    await bot.telegram.sendMessage(assignedLink, card, { parse_mode: 'Markdown' });
    console.log(`[DEBUG] Ticket ${e.ticketId} sent successfully to ${assignedLink}`);
    return true;
  } catch (err) {
    console.error(`[TICKET ${e.ticketId}] Failed to send to ${assignedLink}:`, err.message);
    return false;
  }
}

// ─── Main menu keyboard ───────────────────────────────────────────────────────
function mainMenuKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('🛒 Orders', 'menu_orders'),   Markup.button.callback('💳 Payment', 'menu_payment')],
    [Markup.button.callback('👤 Account', 'menu_account'), Markup.button.callback('📦 Delivery', 'menu_delivery')],
    [Markup.button.callback('🔍 Products', 'menu_products'),Markup.button.callback('🔧 Technical', 'menu_technical')],
    [Markup.button.callback('💬 Consultation', 'menu_consultation'), Markup.button.callback('📞 Talk to Support', 'menu_human')],
  ]);
}

// ─── Menu topic responses ─────────────────────────────────────────────────────
const MENU_TOPICS = {
  menu_orders: {
    text: "What do you need help with for orders?",
    buttons: [
      [{ text: "📍 Track my order", data: "flow_track_order" }],
      [{ text: "❌ Cancel an order", data: "flow_cancel_order" }],
      [{ text: "🔁 Reorder something", data: "faq_reorder" }],
      [{ text: "📊 What do order statuses mean?", data: "faq_order_status" }],
      [{ text: "⬅️ Back to menu", data: "main_menu" }],
    ],
  },
  menu_payment: {
    text: "What's your payment question?",
    buttons: [
      [{ text: "💳 What payment methods are there?", data: "faq_payment_methods" }],
      [{ text: "⏳ My payment is still pending", data: "flow_payment_pending" }],
      [{ text: "🏦 How does bank transfer work?", data: "faq_bank_transfer" }],
      [{ text: "💰 What is the processing fee?", data: "faq_processing_fee" }],
      [{ text: "⬅️ Back to menu", data: "main_menu" }],
    ],
  },
  menu_account: {
    text: "Account help — what do you need?",
    buttons: [
      [{ text: "🔑 Can't log in", data: "flow_cant_login" }],
      [{ text: "📱 Didn't receive OTP code", data: "flow_otp_not_received" }],
      [{ text: "🔒 Reset my password", data: "faq_reset_password" }],
      [{ text: "✏️ Edit my profile", data: "faq_edit_profile" }],
      [{ text: "⬅️ Back to menu", data: "main_menu" }],
    ],
  },
  menu_delivery: {
    text: "Delivery help — what's going on?",
    buttons: [
      [{ text: "📍 Set my delivery location", data: "flow_set_location" }],
      [{ text: "📝 Add delivery instructions", data: "faq_delivery_note" }],
      [{ text: "🚚 Order hasn't arrived", data: "flow_order_not_received" }],
      [{ text: "⬅️ Back to menu", data: "main_menu" }],
    ],
  },
  menu_products: {
    text: "Product questions — pick one:",
    buttons: [
      [{ text: "🔍 How to search for a product", data: "faq_search_product" }],
      [{ text: "🏷️ What does a discount mean?", data: "faq_discount" }],
      [{ text: "📦 Product is out of stock", data: "faq_out_of_stock" }],
      [{ text: "⭐ How do reviews work?", data: "faq_reviews" }],
      [{ text: "⬅️ Back to menu", data: "main_menu" }],
    ],
  },
  menu_technical: {
    text: "Technical issue — what's happening?",
    buttons: [
      [{ text: "📵 No internet / connection error", data: "faq_no_internet" }],
      [{ text: "🐢 App is slow or freezing", data: "faq_app_slow" }],
      [{ text: "🗺️ Map won't load", data: "faq_map_error" }],
      [{ text: "📤 Receipt upload failed", data: "flow_receipt_upload" }],
      [{ text: "🔧 Server error", data: "faq_server_error" }],
      [{ text: "⬅️ Back to menu", data: "main_menu" }],
    ],
  },
  menu_consultation: {
    text: "The *Consultation* feature connects you with a real pharmacist for personalized health advice.\n\n⚠️ Note: this feature requires a *separate payment* to access. The fee is shown before you start.\n\nFor medical questions about specific products, symptoms, or drug interactions, please use the Consultation feature or contact a healthcare professional — that's beyond what I can safely advise on.",
    buttons: [
      [{ text: "💰 How much does it cost?", data: "faq_consultation_fee" }],
      [{ text: "📞 Talk to support about consultation", data: "menu_human" }],
      [{ text: "⬅️ Back to menu", data: "main_menu" }],
    ],
  },
  menu_human: {
    text: null, // handled separately — shows escalation message
  },
};

// ─── Static FAQ callback responses ────────────────────────────────────────────
const FAQ_CALLBACKS = {
  faq_reorder:          "Go to *Orders* → *Order History*, open any past order, and tap *Reorder* to add the same items to your cart.",
  faq_order_status:     "Order status meanings:\n\n⏳ *Pending* — placed, awaiting payment/processing\n✅ *Paid* — confirmed, being prepared\n🚚 *Delivering* — on its way\n📦 *Delivered* — arrived\n❌ *Cancelled* — cancelled\n⚠️ *Payment Failed* — payment wasn't successful",
  faq_payment_methods:  "QuesanBot supports:\n\n💳 *Chapa* — telebirr, CBE, Amole, card\n🏦 *Bank transfer* — manual transfer + receipt upload\n💵 *Cash on delivery* — pay at your door\n\nAvailable options are shown at checkout.",
  faq_bank_transfer:    "Select *Bank Transfer* at checkout. The app shows you the account number. Transfer the amount using your banking app, then take a clear photo of your receipt and upload it in the app. Our team verifies it manually.",
  faq_processing_fee:   "Some payment methods include an extra fee charged by the payment provider (not by QuesanBot). You'll see a full breakdown at checkout: *Subtotal + Processing Fee = Total*.",
  faq_reset_password:   "On the login screen, tap *Forgot password?* → enter your phone number → verify with the OTP code → set your new password.",
  faq_edit_profile:     "Go to *Profile* → *Edit Profile* to update your name, email, and profile photo.",
  faq_delivery_note:    "At checkout, there's an optional *Delivery Note* field (max 300 characters). Use it for instructions like: \"Near St. George Church, 2nd floor, blue door.\"",
  faq_search_product:   "Tap the 🔍 search icon on the home screen. Type the product name, brand, or ingredient — e.g. \"Vitamin C\", \"Paracetamol\", \"moisturizer\".",
  faq_discount:         "The *Old Price* is the original price. The current price is what you pay. You'll also see *\"You saved X ETB\"* showing your saving.",
  faq_out_of_stock:     "Out of Stock means the product is temporarily unavailable. You can't add it to your cart right now. Stock is updated regularly — check back soon.",
  faq_reviews:          "Logged-in users can leave one review per product: 1–5 stars plus a comment. You can edit or delete your own review anytime.",
  faq_no_internet:      "Check your Wi-Fi or mobile data. If you're connected but still seeing the error, close the app completely and reopen it.",
  faq_app_slow:         "Try these steps:\n1. Check your internet connection\n2. Close and reopen the app\n3. Clear the app cache (Settings → Apps → QuesanBot → Storage → Clear Cache)\n4. If all else fails, reinstall the app",
  faq_map_error:        "Make sure you have a stable internet connection and that *Location permission* is enabled for QuesanBot in your phone settings. If the map still won't load, use \"Last saved location\" or contact support.",
  faq_server_error:     "If you see a \"Server unavailable\" error, our system may be undergoing brief maintenance. Wait a few minutes and try again. If it persists for more than 30 minutes, contact our support team.",
  faq_consultation_fee: "The consultation fee is shown to you before you start the session. It varies — open the Consultation feature in the app to see the current rate.",
};

// ─── Bot setup ────────────────────────────────────────────────────────────────
const bot = new Telegraf(BOT_TOKEN);

// /start
bot.start(async (ctx) => {
  const name = ctx.from?.first_name || 'there';
  resetFlow(ctx.from.id);
  getSession(ctx.from.id).retries = 0;
  await ctx.reply(
    `Hey ${name}! 👋 Welcome to *QuesanBot Support*.\n\nI can walk you through anything — orders, payments, account issues, delivery, and more.\n\nWhat can I help you with today?`,
    { parse_mode: 'Markdown', ...mainMenuKeyboard() }
  );
});

// /help
bot.help(async (ctx) => {
  await ctx.reply("Here's everything I can help with — just tap a topic:", mainMenuKeyboard());
});

// /menu
bot.command('menu', async (ctx) => {
  resetFlow(ctx.from.id);
  await ctx.reply("Main menu — what do you need?", mainMenuKeyboard());
});

// /agent — direct escalation command
bot.command('agent', async (ctx) => {
  return startEscalation(ctx, 'User requested support via /agent command.');
});

// ─── Callback query handler (all button presses) ──────────────────────────────
bot.on('callback_query', async (ctx) => {
  const data = ctx.callbackQuery.data;
  const userId = ctx.from.id;
  const session = getSession(userId);

  await ctx.answerCbQuery(); // dismiss loading spinner

  // Main menu
  if (data === 'main_menu') {
    resetFlow(userId);
    return ctx.reply("Main menu:", mainMenuKeyboard());
  }

  // Start a guided flow from a button
  if (data.startsWith('flow_')) {
    const flowName = data.replace('flow_', '');
    if (FLOWS[flowName]) {
      session.flow = flowName;
      session.step = 0;
      return sendFlowStep(ctx, flowName, 0);
    }
  }

  // Static FAQ button
  if (data.startsWith('faq_')) {
    const answer = FAQ_CALLBACKS[data];
    if (answer) {
      return ctx.reply(answer + '\n\n_Anything else?_', {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([[Markup.button.callback('⬅️ Back to menu', 'main_menu')]]),
      });
    }
  }

  // Menu topic buttons (menu_orders, menu_payment, etc.)
  if (data.startsWith('menu_')) {
    if (data === 'menu_human') {
      return startEscalation(ctx, 'User requested human support from menu.');
    }
    const topic = MENU_TOPICS[data];
    if (topic) {
      return ctx.reply(topic.text, {
        parse_mode: 'Markdown',
        ...buildKeyboard(topic.buttons),
      });
    }
  }

  // Flow callback responses
  const response = CALLBACK_RESPONSES[data];
  if (response) {
    if (response.escalate) {
      resetFlow(userId);
      // Build context string from the callback key so the ticket has background
      const triggerNote = response.reply
        ? `Via bot flow (${data}):\n${response.reply.replace(/\*/g, '')}`
        : `Via bot flow: ${data}`;
      if (response.reply) await ctx.reply(response.reply, { parse_mode: 'Markdown' });
      return startEscalation(ctx, triggerNote);
    }
    if (response.end) {
      resetFlow(userId);
      const suffix = '\n\n_Need anything else?_';
      return ctx.reply((response.reply || '') + suffix, {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Main menu', 'main_menu')]]),
      });
    }
    if (response.nextStep) {
      // Advance the current flow by one step
      session.step += 1;
      if (response.reply) await ctx.reply(response.reply, { parse_mode: 'Markdown' });
      return sendFlowStep(ctx, session.flow, session.step);
    }
    if (response.reply) {
      return ctx.reply(response.reply, { parse_mode: 'Markdown' });
    }
  }

  // ⚠️ ESCALATION CALLBACKS — handled explicitly here since bot.action() won't work with bot.on('callback_query')
  if (data === 'escalate_confirm') {
    console.log('[DEBUG] escalate_confirm detected in generic callback handler');
    const e = session.escalation;
    if (!e) return ctx.reply("No active ticket found.");
    e.stage = 'done';
    const sent = await sendTicketToSupport(bot, session, ctx);
    const assignedLink = SUPPORT.getNextLink();
    
    if (sent) {
      let confirmMsg = 
        `✅ *Ticket submitted!*\n\n` +
        `Your ticket *${e.ticketId}* has been sent to our support team.\n\n`;
      if (assignedLink) {
        confirmMsg += `📞 *Your support agent:* ${assignedLink}\n\n` +
                     `They'll reach out to you shortly. You can also contact them directly on Telegram.\n\n`;
      }
      confirmMsg += `🕐 *Available:* ${SUPPORT.hours}\n\n` +
                   `_Keep your ticket ID handy: \`${e.ticketId}\`_`;
      await ctx.reply(confirmMsg, { parse_mode: 'Markdown', ...mainMenuKeyboard() });
    } else {
      let fallbackMsg = 
        `I wasn't able to auto-send the ticket right now, but here are your ticket details to share with the team manually:\n\n` +
        `🔖 *Ticket ID:* \`${e.ticketId}\`\n`;
      if (SUPPORT.links.length > 0) {
        fallbackMsg += `📞 *Support contacts:* ${SUPPORT.links.join(' • ')}\n`;
      }
      fallbackMsg += `📧 *Email:* ${SUPPORT.email}\n` +
                    `📞 *Phone:* ${SUPPORT.phone}\n` +
                    `🕐 *Hours:* ${SUPPORT.hours}`;
      await ctx.reply(fallbackMsg, { parse_mode: 'Markdown', ...mainMenuKeyboard() });
    }
    session.escalation = null;
    return;
  }

  if (data === 'escalate_submit') {
    console.log('[DEBUG] escalate_submit detected');
    const e = session.escalation;
    if (!e) return ctx.reply("No active ticket. Type /agent to start one.");
    e.stage = 'confirm';
    const escapedIssue = e.issue
      .replace(/\*/g, '\\*')
      .replace(/_/g, '\\_')
      .replace(/\[/g, '\\[')
      .replace(/\]/g, '\\]')
      .replace(/`/g, '\\`')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');
    return ctx.reply(
      `Here's your ticket summary — does this look right?\n\n` +
      `👤 *Name:* ${e.name.replace(/\*/g, '\\*').replace(/_/g, '\\_')}\n` +
      `📞 *Phone:* ${e.phone.replace(/\*/g, '\\*').replace(/_/g, '\\_')}\n` +
      `📝 *Issue:* ${escapedIssue}\n`,
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('✅ Yes, send it', 'escalate_confirm')],
          [Markup.button.callback('✏️ Edit issue description', 'escalate_edit')],
          [Markup.button.callback('❌ Cancel', 'escalate_cancel')],
        ]),
      }
    );
  }

  if (data === 'escalate_edit') {
    console.log('[DEBUG] escalate_edit detected');
    const e = session.escalation;
    if (!e) return;
    e.stage = 'issue';
    e.issue = '';
    return ctx.reply("Go ahead — describe your issue again and I'll update the ticket.");
  }

  if (data === 'escalate_cancel') {
    console.log('[DEBUG] escalate_cancel detected');
    session.escalation = null;
    return ctx.reply("Ticket cancelled. Back to the main menu.", mainMenuKeyboard());
  }
});

// ─── Text message handler ─────────────────────────────────────────────────────
bot.on('text', async (ctx) => {
  const raw = ctx.message.text.trim();
  const userId = ctx.from.id;
  const session = getSession(userId);
  pushHistory(userId, raw);

  // ── Escalation ticket collection (highest priority — user is mid-ticket) ──
  if (session.escalation && session.escalation.stage !== 'done') {
    const e = session.escalation;
    const t = normalise(raw);

    // Allow cancel at any stage
    if (t === 'cancel' || t === 'menu' || t === 'back') {
      session.escalation = null;
      return ctx.reply("No problem — ticket cancelled. Back to the main menu.", mainMenuKeyboard());
    }

    if (e.stage === 'name') {
      e.name = raw;
      e.stage = 'phone';
      return ctx.reply(
        `Got it, *${raw}*. What's your phone number? _(Ethiopian format, e.g. 0911223344)_`,
        { parse_mode: 'Markdown' }
      );
    }

    if (e.stage === 'phone') {
      // Light validation — must have at least 9 digits
      const digits = raw.replace(/\D/g, '');
      if (digits.length < 9) {
        return ctx.reply("That doesn't look like a valid phone number. Please enter your Ethiopian phone number (e.g. 0911223344).");
      }
      e.phone = raw;
      e.stage = 'issue';
      const prefilledNote = e.issue
        ? `\n\nI've already noted the context from our chat. You can add any extra details — order ID, error messages, screenshots description — or just tap *Submit as is*.`
        : '';
      return ctx.reply(
        `Perfect. Now describe your issue in as much detail as you can — order ID, what happened, any error messages.${prefilledNote}`,
        {
          parse_mode: 'Markdown',
          ...(e.issue ? Markup.inlineKeyboard([[Markup.button.callback('📤 Submit as is', 'escalate_submit')]]) : {}),
        }
      );
    }

    if (e.stage === 'issue') {
      // Append user's typed description to any pre-filled context
      e.issue = e.issue ? `${e.issue}\n\nCustomer added: ${raw}` : raw;
      e.stage = 'confirm';
      
      // Escape special Markdown characters in the issue text to avoid parsing errors
      const escapedIssue = e.issue
        .replace(/\*/g, '\\*')
        .replace(/_/g, '\\_')
        .replace(/\[/g, '\\[')
        .replace(/\]/g, '\\]')
        .replace(/`/g, '\\`')
        .replace(/\(/g, '\\(')
        .replace(/\)/g, '\\)');
      
      return ctx.reply(
        `Here's your ticket summary — does this look right?\n\n` +
        `👤 *Name:* ${e.name.replace(/\*/g, '\\*').replace(/_/g, '\\_')}\n` +
        `📞 *Phone:* ${e.phone.replace(/\*/g, '\\*').replace(/_/g, '\\_')}\n` +
        `📝 *Issue:* ${escapedIssue}\n`,
        {
          parse_mode: 'Markdown',
          ...Markup.inlineKeyboard([
            [Markup.button.callback('✅ Yes, send it', 'escalate_confirm')],
            [Markup.button.callback('✏️ Edit issue description', 'escalate_edit')],
            [Markup.button.callback('❌ Cancel', 'escalate_cancel')],
          ]),
        }
      );
    }

    // Fallback — shouldn't normally reach here
    return ctx.reply("Use the buttons above to confirm or edit your ticket.");
  }

  // If user is mid-flow, treat text as "I need help / let me rephrase"
  // and let them continue via buttons — but still try to answer inline
  if (session.flow) {
    // Check if it's a shortcut command
    const t = normalise(raw);
    if (t === 'menu' || t === 'back' || t === 'cancel' || t === 'restart') {
      resetFlow(userId);
      return ctx.reply("No problem — back to the main menu.", mainMenuKeyboard());
    }
    // Otherwise, try to FAQ-match and append "or continue below"
    const match = findAnswer(raw);
    if (match) {
      await ctx.reply(match.answer, { parse_mode: 'Markdown' });
      await ctx.reply("You can also continue with the buttons above, or type *menu* to start fresh.", { parse_mode: 'Markdown' });
      return;
    }
    return ctx.reply("You can use the buttons to continue, or type *menu* to go back to the main menu.", { parse_mode: 'Markdown' });
  }

  // Hard escalation check — trigger collection flow
  if (needsEscalation(raw)) {
    session.retries = 0;
    return startEscalation(ctx, `Trigger phrase detected in message: "${raw}"`);
  }

  // "help" / "menu" shortcut
  if (/^(help|menu|hi|hello|hey|start|hola|salam|selam)[\s!?.]*$/i.test(raw)) {
    session.retries = 0;
    return ctx.reply("Hey! What can I help you with?", mainMenuKeyboard());
  }

  // Amharic detection — respond helpfully
  const ethiopicCount = (raw.match(/[\u1200-\u137F]/g) || []).length;
  if (ethiopicCount > raw.length * 0.25) {
    return ctx.reply(
      "እኔ አሁን በእንግሊዝኛ ብቻ ምላሽ ሊሰጥ እችላለሁ። / I currently only respond in English.\n\n" +
      `For Amharic support, please contact our team:\n📧 ${SUPPORT.email}\n📞 ${SUPPORT.phone}`
    );
  }

  // Detect if the message intent maps to a guided flow
  const flowName = detectFlow(raw);
  if (flowName && FLOWS[flowName]) {
    session.flow = flowName;
    session.step = 0;
    session.retries = 0;
    return sendFlowStep(ctx, flowName, 0);
  }

  // FAQ matching
  const match = findAnswer(raw);
  if (match) {
    session.retries = 0;
    session.topic = match.category;
    return ctx.reply(match.answer + '\n\n_Did that help? Type *menu* for more topics._', {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('✅ Yes, sorted!', 'resolved_yes'),
         Markup.button.callback('❌ Not quite', 'resolved_no')],
        [Markup.button.callback('🏠 Main menu', 'main_menu')],
      ]),
    });
  }

  // Low-confidence: show top suggestions
  const suggestions = findTopMatches(raw, 3);
  if (suggestions.length > 0) {
    session.retries += 1;
    let msg = "I'm not 100% sure, but did you mean one of these?\n\n";
    suggestions.forEach((s, i) => {
      msg += `*${i + 1}.* ${s.keywords[0]}\n`;
    });
    msg += '\nOr type *menu* to browse all topics.';
    return ctx.reply(msg, {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard(
        suggestions.map((s, i) => [
          Markup.button.callback(`${i + 1}. ${s.keywords[0]}`, `suggest_${i}`),
        ]).concat([[Markup.button.callback('🏠 Main menu', 'main_menu')]])
      ),
    });
  }

  // Complete no-match — after 2 consecutive misses, offer ticket
  session.retries += 1;
  if (session.retries >= 2) {
    session.retries = 0;
    return ctx.reply(
      "I've tried a couple of times and I'm not finding the right answer for you. Want me to raise a support ticket so our team can help directly?",
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('� Yes, raise a ticket', 'escalate_start')],
          [Markup.button.callback('🏠 Back to menu', 'main_menu')],
        ]),
      }
    );
  }

  ctx.reply(
    "Hmm, I'm not sure about that one. Try rephrasing, or pick a topic from the menu.",
    { parse_mode: 'Markdown', ...mainMenuKeyboard() }
  );
});

// ─── Suggestion button handler ────────────────────────────────────────────────
// Dynamically created suggestion buttons — we store the last suggestions per user
// Since we can't easily bind dynamic data, we resolve by re-running findTopMatches
// on the last history item when a suggest_ button is pressed
bot.action(/^suggest_(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const idx = parseInt(ctx.match[1], 10);
  const userId = ctx.from.id;
  const session = getSession(userId);
  const lastMsg = session.history[session.history.length - 1] || '';
  const suggestions = findTopMatches(lastMsg, 3);
  if (suggestions[idx]) {
    const faq = suggestions[idx];
    return ctx.reply(faq.answer + '\n\n_Does that answer it?_', {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('✅ Yes, sorted!', 'resolved_yes'),
         Markup.button.callback('❌ Still need help', 'resolved_no')],
        [Markup.button.callback('🏠 Main menu', 'main_menu')],
      ]),
    });
  }
  ctx.reply("Sorry, I lost track of that. Let's try again.", mainMenuKeyboard());
});

// ─── Resolution feedback buttons ──────────────────────────────────────────────
bot.action('resolved_yes', async (ctx) => {
  await ctx.answerCbQuery();
  ctx.reply("Glad I could help! 🎉 Feel free to ask anything else anytime.", mainMenuKeyboard());
});

bot.action('resolved_no', async (ctx) => {
  await ctx.answerCbQuery();
  const userId = ctx.from.id;
  const session = getSession(userId);
  const lastMsg = session.history[session.history.length - 1] || '';
  const flowName = detectFlow(lastMsg);
  if (flowName && FLOWS[flowName]) {
    session.flow = flowName;
    session.step = 0;
    await ctx.reply("Let me walk you through this step by step.");
    return sendFlowStep(ctx, flowName, 0);
  }
  ctx.reply(
    "Let me get you to someone who can help properly.",
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('� Raise a support ticket', 'escalate_start')],
        [Markup.button.callback('🏠 Try a different topic', 'main_menu')],
      ]),
    }
  );
});

// ─── Escalation ticket action handlers ───────────────────────────────────────

// "Raise a ticket" button pressed from any menu/flow
bot.action('escalate_start', async (ctx) => {
  await ctx.answerCbQuery();
  return startEscalation(ctx, 'User requested support via button.');
});

// "Submit as is" — skip custom description, use pre-filled context
bot.action('escalate_submit', async (ctx) => {
  await ctx.answerCbQuery();
  const userId = ctx.from.id;
  const session = getSession(userId);
  if (!session.escalation) return ctx.reply("No active ticket. Type /agent to start one.");
  const e = session.escalation;
  e.stage = 'confirm';
  
  // Escape special Markdown characters in the issue text to avoid parsing errors
  const escapedIssue = e.issue
    .replace(/\*/g, '\\*')
    .replace(/_/g, '\\_')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/`/g, '\\`')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
  
  return ctx.reply(
    `Here's your ticket summary — does this look right?\n\n` +
    `👤 *Name:* ${e.name.replace(/\*/g, '\\*').replace(/_/g, '\\_')}\n` +
    `📞 *Phone:* ${e.phone.replace(/\*/g, '\\*').replace(/_/g, '\\_')}\n` +
    `📝 *Issue:* ${escapedIssue}\n`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('✅ Yes, send it', 'escalate_confirm')],
        [Markup.button.callback('✏️ Edit issue description', 'escalate_edit')],
        [Markup.button.callback('❌ Cancel', 'escalate_cancel')],
      ]),
    }
  );
});

// User confirms — send ticket to support
bot.action('escalate_confirm', async (ctx) => {
  console.log('[DEBUG] escalate_confirm callback triggered');
  await ctx.answerCbQuery();
  const userId = ctx.from.id;
  const session = getSession(userId);
  console.log('[DEBUG] User ID:', userId, 'Has escalation:', !!session.escalation);
  
  if (!session.escalation) return ctx.reply("No active ticket found.");

  const e = session.escalation;
  e.stage = 'done';

  console.log(`[DEBUG] Escalation confirm triggered for ticket ${e.ticketId}`);

  const sent = await sendTicketToSupport(bot, session, ctx);
  
  // Get the assigned support link for display
  const assignedLink = SUPPORT.getNextLink();
  
  console.log(`[DEBUG] Ticket sent: ${sent}, Assigned link: ${assignedLink}`);

  if (sent) {
    let confirmMsg = 
      `✅ *Ticket submitted!*\n\n` +
      `Your ticket *${e.ticketId}* has been sent to our support team.\n\n`;
    
    if (assignedLink) {
      confirmMsg += `📞 *Your support agent:* ${assignedLink}\n\n` +
                   `They'll reach out to you shortly. You can also contact them directly on Telegram.\n\n`;
    }
    
    confirmMsg += `🕐 *Available:* ${SUPPORT.hours}\n\n` +
                 `_Keep your ticket ID handy: \`${e.ticketId}\`_`;

    await ctx.reply(confirmMsg, { parse_mode: 'Markdown', ...mainMenuKeyboard() });
  } else {
    // Fallback if sending failed — give contact info
    let fallbackMsg = 
      `I wasn't able to auto-send the ticket right now, but here are your ticket details to share with the team manually:\n\n` +
      `🔖 *Ticket ID:* \`${e.ticketId}\`\n`;
    
    if (SUPPORT.links.length > 0) {
      fallbackMsg += `📞 *Support contacts:* ${SUPPORT.links.join(' • ')}\n`;
    }
    
    fallbackMsg += `📧 *Email:* ${SUPPORT.email}\n` +
                  `📞 *Phone:* ${SUPPORT.phone}\n` +
                  `🕐 *Hours:* ${SUPPORT.hours}`;

    await ctx.reply(fallbackMsg, { parse_mode: 'Markdown', ...mainMenuKeyboard() });
  }

  session.escalation = null;
  console.log('[DEBUG] Escalation completed and cleared');
});

// User wants to re-type issue
bot.action('escalate_edit', async (ctx) => {
  await ctx.answerCbQuery();
  const userId = ctx.from.id;
  const session = getSession(userId);
  if (!session.escalation) return;
  session.escalation.stage = 'issue';
  session.escalation.issue = ''; // clear so they write fresh
  ctx.reply("Go ahead — describe your issue again and I'll update the ticket.");
});

// User cancels
bot.action('escalate_cancel', async (ctx) => {
  await ctx.answerCbQuery();
  const userId = ctx.from.id;
  const session = getSession(userId);
  session.escalation = null;
  ctx.reply("Ticket cancelled. Back to the main menu.", mainMenuKeyboard());
});

// ─── Launch ────────────────────────────────────────────────────────────────────
bot.launch();
console.log('✅ QuesanBot support bot started.');

// Add error handler
bot.catch((err, ctx) => {
  console.error('[BOT ERROR]', err);
  console.error('[ERROR CONTEXT]', ctx?.updateType, ctx?.update);
});

// Graceful shutdown handler
process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));

// ─── Express health-check (Render free tier requirement) ──────────────────────
const app = express();
const PORT = process.env.PORT || 3000;
app.get('/', (_req, res) => res.send('QuesanBot is running.'));
app.listen(PORT, () => console.log(`✅ Health-check server on port ${PORT}`));
