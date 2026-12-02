// Contact form endpoint: POST /api/contact
// Sends the enquiry from the modal form by SMTP (nodemailer).
// Configuration comes from environment variables only; see .env.example and README.md.
'use strict';

var path = require('path');
var nodemailer = require('nodemailer');
var emails = require('./_lib/emails');

// bundled with the function through "includeFiles" in vercel.json
var BROCHURE_PDF = path.join(process.cwd(), 'brochure', 'allure-ocean-views-brochure.pdf');

// Same subjects as COPY in index.html; chosen server-side so the client cannot set them.
var SUBJECTS = {
  contact: 'Project enquiry — a solution like Allure Ocean Views',
  learn: 'New project — via the Allure Ocean Views case study',
  talk: 'New project — via the Allure Ocean Views case study',
  brochure: 'Brochure request — Allure Ocean Views'
};

// one address only: no spaces, commas, angle brackets, quotes or semicolons
var EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

function str(v, max) {
  if (typeof v !== 'string') return '';
  return v.trim().slice(0, max);
}

// values that end up in mail headers must not carry line breaks
function oneLine(v) {
  return v.replace(/[\r\n]+/g, ' ').trim();
}

function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  var b = req.body;
  if (b && typeof b === 'object' && !Buffer.isBuffer(b)) return b;
  if (Buffer.isBuffer(b)) b = b.toString('utf8');
  if (typeof b === 'string') {
    try { return JSON.parse(b) || {}; } catch (e) { return null; }
  }
  return {};
}

// ---- request limits ---------------------------------------------------------------
// Counted in the function's own memory, so they hold per running instance, not across
// instances. The shared limit is the rate-limit rule on /api/contact in the Vercel
// Firewall; these are the second line behind it.
var WINDOW_MS = 10 * 60 * 1000;
var LIMITS = { ip: 5, recipient: 3, all: 40 };
var hits = { ip: new Map(), recipient: new Map(), all: new Map() };

function clientIp(req) {
  return (header(req, 'x-real-ip') || header(req, 'x-forwarded-for').split(',')[0] || 'unknown').trim();
}

// true when this key is still inside its allowance; counts the request when it is
function allow(kind, key, now) {
  var map = hits[kind];
  var list = (map.get(key) || []).filter(function (t) { return now - t < WINDOW_MS; });
  if (list.length >= LIMITS[kind]) { map.set(key, list); return false; }
  list.push(now);
  map.set(key, list);
  if (map.size > 5000) {
    map.forEach(function (v, k) { if (!v.length || now - v[v.length - 1] >= WINDOW_MS) map.delete(k); });
  }
  return true;
}

// One line per outcome, with no name, address or message in it.
function log(event, detail) {
  console.log('[contact] ' + event + (detail ? ' ' + detail : ''));
}

function tooMany(res) {
  res.setHeader('Retry-After', String(Math.ceil(WINDOW_MS / 1000)));
  return send(res, 429, { ok: false, error: 'too_many_requests' });
}

function header(req, name) {
  var v = req.headers && req.headers[name];
  return Array.isArray(v) ? String(v[0] || '') : String(v || '');
}

// The form posts JSON from the site's own pages. A request from another site's page,
// or a form-style post that skips the browser's preflight, is refused.
function sameOrigin(req) {
  var origin = header(req, 'origin');
  var host = (header(req, 'x-forwarded-host') || header(req, 'host')).toLowerCase();
  if (!origin || !host) return false;
  try { return new URL(origin).host.toLowerCase() === host; } catch (e) { return false; }
}

module.exports = async function (req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { ok: false, error: 'method_not_allowed' });
  }
  if (header(req, 'content-type').toLowerCase().indexOf('application/json') !== 0) {
    log('refused', 'reason=content-type');
    return send(res, 415, { ok: false, error: 'unsupported_media_type' });
  }
  if (!sameOrigin(req)) {
    log('refused', 'reason=origin');
    return send(res, 403, { ok: false, error: 'forbidden' });
  }

  var body = readBody(req);
  if (!body || typeof body !== 'object') return send(res, 400, { ok: false, error: 'bad_request' });

  // honeypot: real visitors never fill this in; pretend success and send nothing
  if (typeof body.website === 'string' ? body.website.trim() : body.website) {
    log('refused', 'reason=honeypot');
    return send(res, 200, { ok: true });
  }

  var mode = Object.prototype.hasOwnProperty.call(SUBJECTS, body.mode) ? body.mode : 'contact';
  var name = oneLine(str(body.name, 80));
  var email = oneLine(str(body.email, 254));
  var company = oneLine(str(body.company, 200));
  var message = str(body.message, 5000);

  var fields = [];
  if (!name) fields.push('name');
  if (!email || !EMAIL_RE.test(email)) fields.push('email');
  if (mode !== 'brochure' && !message) fields.push('message');
  if (fields.length) {
    log('refused', 'reason=invalid fields=' + fields.join(','));
    return send(res, 400, { ok: false, error: 'invalid', fields: fields });
  }

  // at most 5 sends per visitor, 3 per recipient and 40 in all, every 10 minutes
  var now = Date.now();
  if (!allow('ip', clientIp(req), now) || !allow('recipient', email.toLowerCase(), now) || !allow('all', 'all', now)) {
    log('refused', 'reason=rate-limit');
    return tooMany(res);
  }

  var env = process.env;
  var user = env.SMTP_USER;
  var pass = env.SMTP_PASS;
  if (!user || !pass) {
    console.error('[contact] SMTP_USER / SMTP_PASS not set');
    return send(res, 500, { ok: false, error: 'not_configured' });
  }
  var port = parseInt(env.SMTP_PORT, 10) || 465;

  // The brochure goes out as a download link. BROCHURE_ATTACH=true attaches the 9 MB PDF instead.
  var attach = String(env.BROCHURE_ATTACH || 'false').trim().toLowerCase() === 'true';
  var data = { mode: mode, name: name, email: email, company: company, message: message, date: new Date(), attach: attach };

  var from = env.MAIL_FROM || user;
  var to = env.MAIL_TO || 'mail@makeitvisually.com';
  var transporter = nodemailer.createTransport({
    host: env.SMTP_HOST || 'smtp.gmail.com',
    port: port,
    secure: port === 465,
    auth: { user: user, pass: pass }
  });

  // 1. notification to the studio; this one decides success
  var adminMail = emails.admin(data, SUBJECTS[mode], env);
  try {
    await transporter.sendMail({
      from: from,
      to: to,
      replyTo: { name: name, address: email },
      subject: adminMail.subject,
      text: adminMail.text,
      html: adminMail.html
    });
  } catch (err) {
    console.error('[contact] send failed:', err && err.message ? err.message : err);
    return send(res, 502, { ok: false });
  }

  // 2. confirmation to the visitor; a failure here is logged only.
  // "Let's talk" (Make It Visually) gets the studio's own email with no attachment;
  // the other modes get the Allure email with the brochure (link or attachment), unless SEND_BROCHURE=false.
  var miv = emails.isMiv(mode);
  if (miv || String(env.SEND_BROCHURE || 'true').trim().toLowerCase() !== 'false') {
    var visitorMail = emails.visitor(data, env);
    // the sender's display name matches the brand in the email: a "Make It Visually" email
    // sent as "Allure Ocean Views" reads as a mismatch to spam filters
    var fromAddr = (String(from).match(/<([^>]+)>/) || [null, String(from)])[1].trim();
    var mail = {
      from: miv ? { name: 'Make It Visually', address: fromAddr } : from,
      to: email,
      replyTo: to,
      subject: visitorMail.subject,
      text: visitorMail.text,
      html: visitorMail.html
    };
    if (!miv && attach) {
      mail.attachments = [{
        filename: 'allure-ocean-views-brochure.pdf',
        path: BROCHURE_PDF,
        contentType: 'application/pdf'
      }];
    }
    try {
      await transporter.sendMail(mail);
    } catch (err) {
      console.error('[contact] visitor confirmation failed:', err && err.message ? err.message : err);
    }
  }

  log('sent', 'mode=' + mode);
  return send(res, 200, { ok: true });
};
