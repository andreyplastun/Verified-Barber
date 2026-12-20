import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAssistBotPayload } from './assistbot-payload';
import { AUTO_REPLY_KZ, AUTO_REPLY_RU, decideAutoReply, dispatchAutoReply, enqueueAutoReply,
  handleAutoReply, isSpecialistPhone } from './wa-autoreply';

const phone = '77000001234';
const incoming = { phone, direction: 'incoming', personalText: true, text: 'Запишите меня к нему' } as const;
const day = 86400000;
const now = 10 * day;
const decision = (text: string, days?: number) => decideAutoReply({ ...incoming, text }, true, false,
  days == null ? null : now - days * day, now);
const db = (query: (sql: string, args: unknown[]) => Promise<{ rows: unknown[] }>) =>
  ({ query } as unknown as Parameters<typeof dispatchAutoReply>[0]);

test('unknown sender gets Russian; Kazakh words and letters select Kazakh', () => {
  assert.equal(decision(incoming.text), 'ru');
  for (const text of ['Сәлеметсіз бе!', 'Маған жазып бер', 'Рахмет, запишите меня', 'ЖАЗЫҢЫЗШЫ', 'І', 'Ү']) {
    assert.equal(decision(text), 'kz');
  }
});
test('specialist phone and WhatsApp numbers normalize across +7 and 8', async () => {
  assert.equal(decideAutoReply(incoming, true, true, null, now), 'specialist');
  for (const field of ['phone', 'whatsapp']) {
    const store = db(async () => ({ rows: [{ [field]: '8 (700) 000-12-34' }] }));
    assert.equal(await isSpecialistPhone(store, '+' + phone), true);
  }
});
test('acknowledgements, emoji, blank messages, codes and visit replies are skipped', () => {
  for (const text of ['спасибо!', 'Спасибо большое 🙏', 'РАХМЕТ', 'ок', ' OK ', '+', '👍🏽', '🙂❤️']) {
    assert.equal(decision(text), 'thanks');
  }
  for (const text of [' ', 'запишите RU-ABCDEFGH2345', 'ru-', 'Да, я был', 'нет, не был', '2026-12-21', '20.12.2026']) {
    assert.equal(decision(text), 'ignored');
  }
});
test('only explicitly incoming personal text can trigger a reply', () => {
  const row = { chatId: `${phone}@c.us`, fromMe: false, body: 'Здравствуйте', type: 'chat' };
  const parsed = parseAssistBotPayload({ messages: [row, { ...row, fromMe: true }, { ...row, type: 'image' },
    { ...row, chatId: '123@g.us' }, { ...row, fromMe: undefined }] });
  assert.deepEqual(parsed.messages.map(m => decideAutoReply(m, true, false, null, now)), ['ru','ignored','ignored']);
  for (const extra of [{}, { fromMe: true }, { direction: 'incoming', type: 'image' }, { direction: 'incoming', isGroup: true }]) {
    const [msg] = parseAssistBotPayload({ phone, text: 'Здравствуйте', ...extra }).messages;
    assert.equal(decideAutoReply(msg, true, false, null, now), 'ignored');
  }
});
test('seven days inclusive are locked; repeat after eight days allowed', () => {
  assert.equal(decision('Привет', 6), 'cooldown');
  assert.equal(decision('Привет', 7), 'cooldown');
  assert.equal(decision('Привет', 8), 'ru');
});
test('disabled, specialist and database failure do not enqueue or send', async () => {
  let attempts = 0;
  const enqueue = async () => { attempts++; return true; };
  const fail = async () => { throw new Error('missing table'); };
  assert.equal(decideAutoReply(incoming, false, false, null, now), 'disabled');
  await handleAutoReply(incoming, false, { isSpecialist: async () => false, enqueue });
  await handleAutoReply(incoming, true, { isSpecialist: async () => true, enqueue });
  await handleAutoReply(incoming, true, { isSpecialist: fail, enqueue });
  await handleAutoReply(incoming, true, { isSpecialist: async () => false, enqueue: (p,l) => enqueueAutoReply(db(fail),p,l) });
  const send = async () => { attempts++; return null; };
  await dispatchAutoReply(db(fail), 1, phone, false, send);
  await assert.rejects(dispatchAutoReply(db(fail), 1, phone, true, send));
  assert.equal(attempts, 0);
});
test('parallel events share one reservation; only the matching claim can send once', async () => {
  for (const [text,expected] of [['Сәлем',AUTO_REPLY_KZ], ['Привет',AUTO_REPLY_RU]]) {
    let lang: unknown;
    let consumed = false;
    const sent: string[] = [];
    const fake = db(async (sql, args) => {
      if (sql.includes('FROM specialists')) return {rows: []};
      if (sql.includes('INSERT INTO wa_autoreply_log')) {
        assert.match(sql,/ON CONFLICT \(phone\) DO UPDATE[\s\S]*last_sent_at < now\(\) - interval '7 days'[\s\S]*INSERT INTO wa_messages/);
        assert.equal(args[0], '+' + phone);
        assert.equal(args[2], expected);
        if (lang) return {rows: []};
        lang = args[1];
        return {rows: [{id: 1}]};
      }
      if (consumed || !lang) return {rows: []};
      consumed = true;
      return {rows: [{lang}]};
    });
    let queued = 0;
    await Promise.all([phone, '87000001234'].map(p => handleAutoReply({...incoming, text, phone:p}, true, {
      isSpecialist: async () => false,
      enqueue: async (number, language) => {
        const ok = await enqueueAutoReply(fake, number, language);
        if (ok) queued++;
        return ok;
      },
    })));
    assert.equal(queued, 1);
    const send = async (body: string) => { sent.push(body); return 'mock'; };
    await dispatchAutoReply(fake, 1, phone, true, send);
    await dispatchAutoReply(fake, 1, phone, true, send);
    assert.deepEqual(sent, [expected]);
  }
});
