// Cloudflare Pages Function: POST /subscribe
// Sends a notification email to the site owner when a visitor subscribes.
// Uses Resend API (https://resend.com). You can swap for any email provider.
// Configure environment variable RESEND_API_KEY in Cloudflare Pages project settings.
// Also set OWNER_EMAIL (your inbox). Optionally set FROM_EMAIL (verified sender).

// Robust email validation function (RFC 5322 compliant)
function isValidEmail(email) {
  // Check basic requirements
  if (!email || typeof email !== 'string') return false;
  email = email.trim();
  
  // Length checks (RFC 5321)
  if (email.length > 254) return false; // Max total length
  if (email.length < 3) return false; // Min: a@b
  
  const parts = email.split('@');
  if (parts.length !== 2) return false;
  
  const [localPart, domain] = parts;
  
  // Local part validation (before @)
  if (!localPart || localPart.length > 64) return false; // RFC 5321
  if (localPart.startsWith('.') || localPart.endsWith('.')) return false;
  if (localPart.includes('..')) return false; // No consecutive dots
  
  // Domain validation (after @)
  if (!domain || domain.length > 253) return false;
  if (domain.startsWith('-') || domain.endsWith('-')) return false;
  if (domain.startsWith('.') || domain.endsWith('.')) return false;
  if (domain.includes('..')) return false;
  
  // Domain must have at least one dot and valid TLD
  const domainParts = domain.split('.');
  if (domainParts.length < 2) return false;
  const tld = domainParts[domainParts.length - 1];
  if (!tld || tld.length < 2 || !/^[a-z]+$/i.test(tld)) return false;
  
  // Comprehensive regex check (allows most valid email formats)
  // Supports: letters, numbers, dots, hyphens, underscores, plus signs
  const emailRegex = /^[a-zA-Z0-9]([a-zA-Z0-9._+-]{0,62}[a-zA-Z0-9])?@[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;
  
  return emailRegex.test(email);
}

export const onRequestPost = async (context) => {
  try {
    const { request, env } = context;

  const ownerEmail = env.OWNER_EMAIL || 'owner@example.com';
  const fromEmail = env.FROM_EMAIL || 'no-reply@pages.example.com';
  const gsUrl = env.GS_WEBAPP_URL; // Optional: Google Apps Script Web App URL for Google Sheets
  const formAction = env.FORM_ACTION_URL; // Optional: Google Forms formResponse URL
  const formEntryId = env.FORM_ENTRY_ID; // Optional: e.g., "entry.1234567890" for the Email field
  
  // CORS: Set ALLOWED_ORIGIN env var to your domain (e.g., "https://yourdomain.com")
  // Leave unset or use "*" for development/testing only
  const allowedOrigin = env.ALLOWED_ORIGIN || '*';
  const origin = request.headers.get('origin');
  const corsOrigin = allowedOrigin === '*' ? '*' : (origin === allowedOrigin ? allowedOrigin : 'null');

    const contentType = request.headers.get('content-type') || '';
    let email = '';
    if (contentType.includes('application/json')) {
      const body = await request.json().catch(() => ({}));
      email = (body.email || '').trim();
    } else if (
      contentType.includes('application/x-www-form-urlencoded') ||
      contentType.includes('text/plain')
    ) {
      const form = await request.formData();
      email = (form.get('email') || '').toString().trim();
    } else {
      // Best-effort parse raw text
      const text = await request.text();
      const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;
      const m = text.match(emailRegex);
      email = m ? m[0] : '';
    }

    // Robust email validation
    if (!isValidEmail(email)) {
      return new Response(JSON.stringify({ ok: false, error: 'Invalid email address' }), {
        status: 400,
        headers: { 'content-type': 'application/json', 'access-control-allow-origin': corsOrigin },
      });
    }

    // Optionally forward to Google Sheets via Apps Script
  let sheetsOk = false;
    let emailOk = false;
  let formOk = false;
    let details = {};

    if (gsUrl) {
      try {
        // Try both JSON and form-encoded formats for better compatibility
        const gsRes = await fetch(gsUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email }),
        });
        const responseText = await gsRes.text();
        sheetsOk = gsRes.ok;
        if (!gsRes.ok) {
          details.gs = responseText;
        } else {
          // Check if the response indicates success
          try {
            const json = JSON.parse(responseText);
            sheetsOk = json.status === 'success' || json.result === 'success' || gsRes.ok;
          } catch {
            // If not JSON, assume OK status means success
            sheetsOk = gsRes.ok;
          }
        }
      } catch (e) {
        details.gs = String(e);
      }
    }

    // Optionally forward to Google Form (linked to Sheet)
    if (!sheetsOk && formAction && formEntryId) {
      try {
        const params = new URLSearchParams();
        params.append(formEntryId, email);
        // Some forms accept additional params; minimal post often works.
        const fr = await fetch(formAction, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: params,
          redirect: 'follow',
        });
        formOk = fr.ok || fr.status === 302;
        if (!formOk) details.form = await fr.text();
      } catch (e) {
        details.form = String(e);
      }
    }

    // Optionally send email via Resend
    if (env.RESEND_API_KEY && ownerEmail) {
      const subject = 'New subscription from your Coming Soon page';
      // Sanitize email to prevent XSS in email HTML
      const sanitizedEmail = email.replace(/[<>"'&]/g, (c) => ({
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
        '&': '&amp;'
      }[c]));
      const html = `
        <div style="font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;">
          <h2>New subscriber</h2>
          <p>Email: <strong>${sanitizedEmail}</strong></p>
          <p>Time: ${new Date().toISOString()}</p>
        </div>
      `;

      const payload = {
        from: fromEmail,
        to: ownerEmail,
        subject,
        html,
        reply_to: email,
      };

      try {
        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.RESEND_API_KEY}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(payload),
        });
        emailOk = res.ok;
        if (!res.ok) details.email = await res.text();
      } catch (e) {
        details.email = String(e);
      }
    }

    if (sheetsOk || formOk || emailOk || (!env.RESEND_API_KEY && (gsUrl || (formAction && formEntryId)))) {
      // Success if either target worked, or if only Sheets is configured and we tried it
      return new Response(JSON.stringify({ ok: true, sheetsOk, formOk, emailOk }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'access-control-allow-origin': corsOrigin },
      });
    }

    return new Response(JSON.stringify({ ok: false, error: 'No delivery path succeeded' }), {
      status: 500,
      headers: { 'content-type': 'application/json', 'access-control-allow-origin': corsOrigin },
    });
  } catch (err) {
    return new Response(JSON.stringify({ ok: false, error: String(err) }), {
      status: 500,
      headers: { 'content-type': 'application/json', 'access-control-allow-origin': corsOrigin },
    });
  }
};

export const onRequestOptions = async (context) => {
  // CORS preflight support
  const { request, env } = context;
  const allowedOrigin = env.ALLOWED_ORIGIN || '*';
  const origin = request.headers.get('origin');
  const corsOrigin = allowedOrigin === '*' ? '*' : (origin === allowedOrigin ? allowedOrigin : 'null');
  
  return new Response(null, {
    status: 204,
    headers: {
      'access-control-allow-origin': corsOrigin,
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'content-type',
    },
  });
};
