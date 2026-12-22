// Todo el envío de email pasa por aquí — si algún día se cambia de
// proveedor (ej. Resend → Amazon SES), solo se toca este archivo.
const RESEND_API_URL = 'https://api.resend.com/emails';

function escaparHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function enviarEmail({ to, subject, html }) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) throw new Error('RESEND_API_KEY no configurada');
  const from = process.env.EMAIL_FROM || 'FixYa <onboarding@resend.dev>';

  const res = await fetch(RESEND_API_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from, to: [to], subject, html }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || `Resend respondió ${res.status}`);
  return data;
}

async function enviarEmailResetPassword({ to, nombre, url, porBloqueo }) {
  const intro = porBloqueo
    ? 'Tu cuenta fue bloqueada tras varios intentos fallidos de inicio de sesión. Para volver a entrar, crea una nueva contraseña:'
    : 'Recibimos una solicitud para restablecer tu contraseña. Para crear una nueva, usa este enlace:';

  const html = `
    <div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;color:#1a1a1a;">
      <h2 style="margin-bottom:4px;">FixYa</h2>
      <p>Hola ${escaparHtml(nombre)},</p>
      <p>${intro}</p>
      <p style="margin:24px 0;">
        <a href="${url}" style="background:#00E5A0;color:#05120A;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold;">Crear nueva contraseña</a>
      </p>
      <p style="font-size:13px;color:#666;">El enlace vence en 1 hora y sirve una sola vez. Si no fuiste tú, ignora este correo — tu contraseña no cambia mientras no uses el enlace.</p>
    </div>`;

  return enviarEmail({
    to,
    subject: porBloqueo ? 'Tu cuenta FixYa fue bloqueada' : 'Restablece tu contraseña de FixYa',
    html,
  });
}

async function enviarEmailRegistroAprobado({ to, nombre }) {
  const url = `${process.env.FRONTEND_APP_URL || 'https://felipeasb98.github.io/fixya-app'}/app.html`;
  const html = `
    <div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;color:#1a1a1a;">
      <h2 style="margin-bottom:4px;">FixYa</h2>
      <p>Hola ${escaparHtml(nombre)},</p>
      <p>Revisamos tus datos y tu cuenta de técnico quedó aprobada. Ya puedes ingresar y recibir trabajos.</p>
      <p style="margin:24px 0;">
        <a href="${url}" style="background:#00E5A0;color:#05120A;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold;">Ingresar a FixYa</a>
      </p>
    </div>`;

  return enviarEmail({ to, subject: 'Tu registro en FixYa fue aprobado', html });
}

module.exports = { enviarEmail, enviarEmailResetPassword, enviarEmailRegistroAprobado };
