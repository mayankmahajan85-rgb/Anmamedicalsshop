// Cloudflare Worker: serves static assets and handles POST /api/quote
// Sends the quotation request to info@anmamedicals.com via Resend (RESEND_API_KEY secret)
// or, without any third-party account, via Cloudflare Email Routing (SEND_EMAIL binding).
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/api/quote') return env.ASSETS.fetch(request);
    if (request.method === 'GET') {   // status check: open /api/quote in a browser to see which email route is active
      return json({ ok: true, route: env.RESEND_API_KEY ? 'resend' : env.SEND_EMAIL ? 'cloudflare-email' : 'none', to: env.TO_EMAIL || null });
    }
    if (request.method !== 'POST') return json({ ok: false, error: 'method' }, 405);

    let d;
    try { d = await request.json(); } catch { return json({ ok: false, error: 'invalid' }, 400); }
    if (d.website) return json({ ok: true, ref: 'OK' });            // honeypot: pretend success to bots

    const clip = (s, n) => String(s ?? '').trim().slice(0, n);
    const lang = clip(d.lang, 5);
    const c = { name: clip(d.name, 120), company: clip(d.company, 160), email: clip(d.email, 160),
                phone: clip(d.phone, 40), address: clip(d.address, 400), notes: clip(d.notes, 2000) };
    const items = Array.isArray(d.items) ? d.items.slice(0, 100).map(i => ({
      id: clip(i.id, 40), name: clip(i.name, 160), qty: Math.max(1, Math.min(999, parseInt(i.qty, 10) || 1)),
      options: Array.isArray(i.options) ? i.options.slice(0, 6).map(o => ({ label: clip(o.label, 40), value: clip(o.value, 160) })) : []
    })) : [];
    if (!c.name || !c.phone || !/^\S+@\S+\.\S+$/.test(c.email) || !items.length) return json({ ok: false, error: 'validation' }, 400);
    if (!env.RESEND_API_KEY && !env.SEND_EMAIL) return json({ ok: false, error: 'not-configured' }, 500);

    const now = new Date();
    const ref = 'AM-' + now.toISOString().slice(2, 10).replace(/-/g, '') + '-' + Math.random().toString(36).slice(2, 6).toUpperCase();
    const rows = items.map(i => `<tr><td style="padding:8px;border:1px solid #ddd">${esc(i.name)}<br><small style="color:#666">${esc(i.id)}</small></td>
      <td style="padding:8px;border:1px solid #ddd">${i.options.map(o => esc(o.label) + ': ' + esc(o.value)).join('<br>')}</td>
      <td style="padding:8px;border:1px solid #ddd;text-align:center">${i.qty}</td></tr>`).join('');
    const htmlBody = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#14232b">
      <h2>New quotation request ${esc(ref)}</h2><p>Customer language: ${esc(lang) || '-'}</p>
      <p><strong>Name:</strong> ${esc(c.name)}<br><strong>Organisation:</strong> ${esc(c.company) || '-'}<br>
      <strong>Email:</strong> ${esc(c.email)}<br><strong>Phone:</strong> ${esc(c.phone)}<br>
      <strong>Delivery address:</strong> ${esc(c.address).replace(/\n/g, '<br>') || '-'}</p>
      <table style="border-collapse:collapse"><thead><tr><th style="padding:8px;border:1px solid #ddd;text-align:left">Product</th><th style="padding:8px;border:1px solid #ddd;text-align:left">Specification</th><th style="padding:8px;border:1px solid #ddd">Quantity</th></tr></thead><tbody>${rows}</tbody></table>
      <p><strong>Remarks:</strong><br>${esc(c.notes).replace(/\n/g, '<br>') || '-'}</p></div>`;
    const text = `New quotation request ${ref}\n\nName: ${c.name}\nOrganisation: ${c.company}\nEmail: ${c.email}\nPhone: ${c.phone}\nAddress: ${c.address}\n\n` +
      items.map(i => `- ${i.qty}x ${i.name} (${i.id}) ${i.options.map(o => o.label + ': ' + o.value).join(', ')}`).join('\n') + `\n\nRemarks: ${c.notes}`;

    const subject = `Quotation request ${ref} – ${c.name}${c.company ? ' (' + c.company + ')' : ''}`;
    if (env.RESEND_API_KEY) {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: env.FROM_EMAIL, to: [env.TO_EMAIL], reply_to: c.email, subject, html: htmlBody, text })
      });
      if (!res.ok) { console.error('Resend error', res.status, await res.text()); return json({ ok: false, error: 'send' }, 502); }
    } else {
      // Cloudflare Email Routing (send_email binding): no third-party account needed
      try {
        const { EmailMessage } = await import('cloudflare:email');
        const b64 = str => { const bytes = new TextEncoder().encode(str); let bin = ''; bytes.forEach(x => bin += String.fromCharCode(x)); return btoa(bin); };
        const wrap = str => str.replace(/(.{76})/g, '$1\r\n');
        const fromAddr = (String(env.FROM_EMAIL || '').match(/<([^>]+)>/) || [null, env.FROM_EMAIL])[1];
        const raw = ['From: ANMA Medicals Shop <' + fromAddr + '>', 'To: ' + env.TO_EMAIL, 'Reply-To: ' + c.email.replace(/[\r\n]/g, ''),
          'Subject: =?UTF-8?B?' + b64(subject.replace(/[\r\n]/g, ' ')) + '?=', 'Date: ' + now.toUTCString(),
          'Message-ID: <' + crypto.randomUUID() + '@anmamedicals.com>', 'MIME-Version: 1.0',
          'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrap(b64(text))].join('\r\n');
        await env.SEND_EMAIL.send(new EmailMessage(fromAddr, env.TO_EMAIL, raw));
      } catch (err) { console.error('Cloudflare email error', String(err)); return json({ ok: false, error: 'send' }, 502); }
    }
    return json({ ok: true, ref });
  }
};
