import type { LowAlert } from './wa-score-replies';

// Same recipient and sender as profile-claim alerts. Plain text for untrusted chat content.
export const adminEmail = 'andreyplastun@gmail.com';
export async function notifyLowScore(alert: LowAlert): Promise<boolean> {
  const key = process.env.RESEND_API_KEY;
  if (!key || process.env.NODE_ENV !== 'production') return false;
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify({
      from: 'WHO <noreply@rateus.kz>',
      to: [adminEmail],
      subject: 'Rateus: низкая оценка в WhatsApp',
      text: `Барбер: ${alert.barber}\nФилиал: ${alert.branch}\nКлиент: ${alert.client || 'Имя не указано'}\nСообщение клиента:\n${alert.raw}`,
    }),
  });
  return response.ok;
}
