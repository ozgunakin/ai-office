// Listelerde gösterilen "son mesaj" önizlemesi: asistanın düz metni, markdown ve kod blokları temizlenmiş halde
export function previewText(text, max = 300) {
  const out = String(text || '')
    .replace(/```[\s\S]*?(```|$)/g, ' ') // kod blokları
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^\|.*\|$/.test(l) && !/^[-|:\s]+$/.test(l)) // tablo satırları
    .map((l) => l
      .replace(/^#{1,6}\s+/, '') // başlık
      .replace(/^>\s?/, '') // alıntı
      .replace(/^([-*+]|\d+[.)])\s+/, '') // liste işareti
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1') // bağlantı
      .replace(/(\*\*|__)(.+?)\1/g, '$2') // kalın
      .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,;:!?]|$)/g, '$1$2') // italik
      .replace(/`([^`]+)`/g, '$1')) // satır içi kod
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}
// Başlık verilmeyen oturumun adı: ilk mesajın ilk satırındaki ilk cümle, selam/rica kalıpları atılır, kelime sınırında en çok 48 karakter.
// Model çağrılmaz; ad açılışta bir kez konur, sonradan değişmez.
export function titleFrom(text, max = 48) {
  const line = String(text || '').replace(/```[\s\S]*?(```|$)/g, '\n').split('\n').map((l) => l.trim()).find(Boolean) || '';
  let t = previewText(line, 1000);
  const orig = t;
  t = t.replace(/^(merhaba|selam|selamlar|hey|hi|hello|günaydın|iyi akşamlar)\b[\s,!.]*/i, '')
    .replace(/^(lütfen|please|can you|could you|would you|rica etsem)\b[\s,]*/i, '');
  if (!t) t = orig;
  const sentence = t.match(/^(.+?)[.!?…]+(\s|$)/);
  if (sentence && sentence[1].length >= 12) t = sentence[1];
  t = t.replace(/[\s.!?,;:…-]+$/, '');
  if (t.length > max) {
    const cut = t.slice(0, max);
    const sp = cut.lastIndexOf(' ');
    t = `${(sp >= 20 ? cut.slice(0, sp) : cut.slice(0, max - 1)).replace(/[\s,;:-]+$/, '')}…`;
  }
  if (t && t[0] !== 'i' && t[0] !== 'ı') t = t[0].toLocaleUpperCase('tr') + t.slice(1);
  return t;
}
// Asistan metni gibi gelen hesap/oturum hataları önizlemeye yazılmaz
export const isNoiseText = (text) => /^\s*(Not logged in|Please run \/login|Invalid API key|Credit balance is too low|API Error|Your organization has disabled|Claude AI usage limit|You've hit your)/i.test(String(text || ''));

// Provider-injected context belongs to the model, not the visible conversation.
export const isProviderContext = (text) => /^\s*(?:# AGENTS\.md instructions(?: for [^\n]+)?\s*\n+<INSTRUCTIONS>|<(?:environment_context|user_instructions|permissions|developer_instructions)(?:\s[^>]*|)>)/.test(String(text || ''));

// Match provider limit notices, not ordinary discussion of limits or tool failures.
export const isUsageLimit = (text) => /^\s*(?:(?:API Error:\s*)?429\b|(?:Error:\s*)?(?:usage_limit_reached|rate_limit_exceeded|rate_limit_error|insufficient_quota)\b|you(?:'|’)ve (?:hit|reached) (?:your |the )?(?:usage |rate |session |weekly |daily )?limit\b|you have (?:hit|reached|exceeded) (?:your |the )?(?:usage |rate |session |weekly |daily )?limit\b|(?:usage|rate) limit (?:reached|exceeded)\b|claude ai usage limit\b|credit balance is too low\b|you exceeded your current quota\b|you have exhausted your (?:daily |monthly )?quota\b|too many requests\b)/i.test(String(text || ''));
export function latestTurnHasLimit(events) {
 for (const e of [...events].reverse()) {
  if (e.kind === 'user') break;
  if (['error','text','info'].includes(e.kind) && isUsageLimit(e.message || e.text)) return true;
 }
 return false;
}
